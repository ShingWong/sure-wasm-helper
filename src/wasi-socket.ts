// SPDX-License-Identifier: MIT
// Portable adapter around a WASI 0.2 `wasi-socket-server` component. Node's
// WASI has no sockets, so this shells out to a runtime (wasmtime by default).
// There is no native addon and no network access in this module itself.

import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { Readable } from "node:stream";
import { HelperError } from "./wasm-loader.js";

export interface WasiSpawnedProcess {
  stdout: Readable | null;
  stderr: Readable | null;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "exit" | "close", listener: (code: number | null) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface WasiSpawnOptions {
  env?: NodeJS.ProcessEnv;
  stdio?: Array<"ignore" | "pipe" | "inherit">;
  windowsHide?: boolean;
}

export type WasiSpawnImpl = (
  command: string,
  args: string[],
  options: WasiSpawnOptions,
) => WasiSpawnedProcess;

export interface WasiSocketPortOptions {
  /** Path to the compiled WASI 0.2 socket component. */
  componentPath: string;
  /** Runtime binary or absolute path. Defaults to `wasmtime`. */
  runtime?: string;
  /** Extra environment for the child. Merged over process.env. */
  env?: NodeJS.ProcessEnv;
  /** Injectable spawn for tests. Defaults to node:child_process.spawn. */
  spawnImpl?: WasiSpawnImpl;
}

export interface WasiConnectOptions {
  address: string;
  message?: string;
  tls?: boolean;
  timeoutMs?: number;
}

export interface WasiConnectResult {
  connected: boolean;
  reply: string;
  stderr: string;
}

export interface WasiListenOptions {
  address: string;
  onLine: (line: string) => void;
}

export interface WasiListenHandle {
  close(): void;
  child: WasiSpawnedProcess;
}

export type WasiMode = "connect" | "listen";

export interface WasiArgsOptions {
  componentPath: string;
  address: string;
  message?: string;
  tls?: boolean;
}

const RUNTIME_FLAGS = [
  "-S",
  "cli=y",
  "-S",
  "tcp=y",
  "-S",
  "allow-ip-name-lookup=y",
  "-S",
  "inherit-network=y",
];

const defaultSpawn: WasiSpawnImpl = (command, args, options) =>
  spawn(command, args, options) as unknown as WasiSpawnedProcess;

/** Build the runtime argv. Exported so tests assert flags without spawning. */
export function argsFor(mode: WasiMode, options: WasiArgsOptions): string[] {
  const flags = [...RUNTIME_FLAGS];
  if (mode === "connect" && options.tls) flags.push("-S", "tls=y");
  const args = ["run", ...flags, options.componentPath, mode, options.address];
  if (mode === "connect" && options.message !== undefined) args.push(options.message);
  return args;
}

async function canExecute(path: string): Promise<boolean> {
  try {
    await access(path, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve a runtime name against PATH, or accept an explicit path. */
export async function resolveRuntime(runtime: string): Promise<string | null> {
  if (runtime.includes("/") || runtime.includes("\\")) {
    return (await canExecute(runtime)) ? runtime : null;
  }
  const path = process.env["PATH"] ?? "";
  const exts =
    process.platform === "win32"
      ? (process.env["PATHEXT"] ?? ".EXE;.CMD;.BAT;.COM").split(";")
      : [""];
  for (const dir of path.split(delimiter)) {
    if (dir.length === 0) continue;
    for (const ext of exts) {
      const candidate = join(dir, runtime + ext);
      if (await canExecute(candidate)) return candidate;
    }
  }
  return null;
}

function failed(message: string, cause?: unknown): HelperError {
  return new HelperError("E_WASI_SOCKET_FAILED", message, { cause });
}

export class WasiSocketPort {
  readonly componentPath: string;
  readonly runtime: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly spawnImpl: WasiSpawnImpl;

  constructor(options: WasiSocketPortOptions) {
    this.componentPath = options.componentPath;
    this.runtime = options.runtime ?? "wasmtime";
    this.env = { ...process.env, ...(options.env ?? {}) };
    this.spawnImpl = options.spawnImpl ?? defaultSpawn;
  }

  /** True when both the runtime and the component file are usable. */
  async available(): Promise<boolean> {
    try {
      await access(this.componentPath, constants.R_OK);
    } catch {
      return false;
    }
    return (await resolveRuntime(this.runtime)) !== null;
  }

  private async runtimePath(): Promise<string> {
    if (!(await this.available())) {
      throw new HelperError(
        "E_WASI_SOCKET_UNAVAILABLE",
        `WASI socket prerequisites missing: runtime '${this.runtime}' or component '${this.componentPath}'`,
      );
    }
    const resolved = await resolveRuntime(this.runtime);
    if (!resolved) {
      throw new HelperError("E_WASI_SOCKET_UNAVAILABLE", `runtime '${this.runtime}' not found on PATH`);
    }
    return resolved;
  }

  /** Open a connection, optionally send one message, and collect the reply. */
  async connect(options: WasiConnectOptions): Promise<WasiConnectResult> {
    const runtimePath = await this.runtimePath();
    const timeoutMs = options.timeoutMs ?? 30000;
    const args = argsFor("connect", {
      componentPath: this.componentPath,
      address: options.address,
      message: options.message,
      tls: options.tls === true,
    });

    let child: WasiSpawnedProcess;
    try {
      child = this.spawnImpl(runtimePath, args, {
        env: this.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      throw failed(`could not spawn '${runtimePath}'`, error);
    }

    return new Promise<WasiConnectResult>((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill("SIGKILL");
        reject(new HelperError("E_WASI_SOCKET_TIMEOUT", `connect timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string | Buffer) => {
        stdout += String(chunk);
      });
      child.stderr?.on("data", (chunk: string | Buffer) => {
        stderr += String(chunk);
      });
      child.on("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(failed(`could not run '${runtimePath}'`, error));
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ connected: code === 0, reply: stdout, stderr });
      });
    });
  }

  /**
   * Start a listening child and stream stdout lines.
   *
   * The component owns framing; this adapter only splits on newlines. `close`
   * sends SIGTERM and returns immediately.
   */
  async listen(options: WasiListenOptions): Promise<WasiListenHandle> {
    const runtimePath = await this.runtimePath();
    const args = argsFor("listen", {
      componentPath: this.componentPath,
      address: options.address,
    });
    let child: WasiSpawnedProcess;
    try {
      child = this.spawnImpl(runtimePath, args, {
        env: this.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      throw failed(`could not spawn '${runtimePath}'`, error);
    }

    let buffer = "";
    const emit = (line: string): void => {
      try {
        options.onLine(line);
      } catch {
        // A consumer's callback must not take down the child's stream.
      }
    };
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string | Buffer) => {
      buffer += String(chunk);
      for (;;) {
        const at = buffer.indexOf("\n");
        if (at === -1) break;
        const line = buffer.slice(0, at).replace(/\r$/, "");
        buffer = buffer.slice(at + 1);
        emit(line);
      }
    });
    child.on("error", (error) => {
      emit(`error: ${error.message}`);
    });
    child.on("close", () => {
      if (buffer.length > 0) {
        emit(buffer.replace(/\r$/, ""));
        buffer = "";
      }
    });

    return {
      close(): void {
        try {
          child.kill("SIGTERM");
        } catch {
          // Already gone.
        }
      },
      child,
    };
  }
}

export function createWasiSocketPort(options: WasiSocketPortOptions): WasiSocketPort {
  return new WasiSocketPort(options);
}

/** Present so callers can test the child type without importing node types. */
export type WasiChild = ChildProcess;
