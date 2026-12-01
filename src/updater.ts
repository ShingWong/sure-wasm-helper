// SPDX-License-Identifier: MIT
// Generic self-update: manifest check, streaming verified download, executable
// swap by rename. No product manifest URL or path is baked in.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, copyFile, mkdir, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { HelperError } from "./wasm-loader.js";

export interface UpdateAsset {
  build?: string;
  url: string;
  sha256: string;
  size?: number;
  /** ISO timestamp of the published build, used to avoid downgrades. */
  builtAt?: string;
}

export interface UpdateManifest {
  version: string;
  released?: string;
  assets: Record<string, UpdateAsset>;
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface SelfUpdaterOptions {
  appName: string;
  manifestUrl: string;
  currentVersion: string;
  currentBuild: string;
  /** ISO timestamp of the running build, when the packager recorded one. */
  currentBuiltAt?: string;
  downloadsDir?: string;
  fetchImpl?: FetchLike;
  env?: NodeJS.ProcessEnv;
  platform?: string;
  execPath?: string;
  /** Environment variable that carries the original argv. */
  launchEnv?: string;
  /** Arguments used when relaunching after a swap. Defaults to argv/env. */
  relaunchArgs?: string[];
}

export interface UpdateCheckResult {
  ok: boolean;
  current: string;
  latest: string;
  updateAvailable: boolean;
  asset: UpdateAsset | null;
  code?: string;
  error?: string;
  /** Human-readable reason when no update is offered. */
  reason?: string;
}

export interface UpdateDownloadResult {
  ok: boolean;
  path?: string;
  bytes?: number;
  sha256?: string;
  build?: string;
  code?: string;
  error?: string;
}

export interface UpdateApplyResult {
  ok: boolean;
  restarting?: boolean;
  path?: string;
  target?: string;
  build?: string;
  code?: string;
  error?: string;
}

export interface ApplyUpdateSwapOptions {
  /** Process that must exit before the running image can be replaced. */
  pid: number;
  /** Executable to replace. */
  target: string;
  /** Arguments the new build is started with. */
  relaunchArgs?: string[];
  waitMs?: number;
  pollMs?: number;
  /** The verified helper binary to copy into place. */
  execPath?: string;
  platform?: string;
  /**
   * Override the rename used to move the verified helper to `<target>.new`.
   * Defaults to `fs/promises.rename`; an `EXDEV` result falls back to
   * copy + chmod + remove.
   */
  renameImpl?: (from: string, to: string) => Promise<void>;
}

export interface ApplyUpdateSwapResult {
  ok: true;
  backup: string;
}

function assetKey(platform: string, arch: string): string {
  return `${platform}-${arch}`;
}

function isNodeExecutable(execPath: string): boolean {
  return /^node(\.exe)?$/i.test(basename(execPath));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Loopback hosts for which plain HTTP is accepted (tests and local releases). */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/**
 * Refuse anything that is not HTTPS, except explicit loopback HTTP.
 *
 * Update payloads are executable, so a plain-HTTP URL anywhere other than the
 * local machine is a remote-code-execution path; reject before fetching.
 */
function assertSecureUrl(raw: string): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch (error) {
    throw new HelperError("E_UPDATE_INSECURE_URL", `invalid update URL '${String(raw)}'`, {
      cause: error,
    });
  }
  if (url.protocol === "https:") return;
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return;
  throw new HelperError(
    "E_UPDATE_INSECURE_URL",
    `refusing insecure update URL '${String(raw)}' (https required; http is loopback-only)`,
  );
}

function storedRelaunchArgs(env: NodeJS.ProcessEnv, fallback: string[], launchEnv?: string): string[] {
  const candidates = [
    ...(launchEnv ? [launchEnv] : []),
    "SURE_APP_LAUNCH_ARGS",
    "SURE_LAUNCH_ARGS",
  ];
  for (const name of candidates) {
    const raw = env[name];
    if (typeof raw === "string" && raw.length > 0) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
          return parsed as string[];
        }
      } catch {
        // A malformed stash must not block an update; try the next name.
      }
    }
  }
  return fallback;
}

function looseFilename(url: string, appName: string, build: string, platform: string): string {
  let name = "";
  try {
    name = basename(new URL(url).pathname);
  } catch {
    name = "";
  }
  if (name.length === 0 || name === "/") {
    name = `${appName}-${build}${platform === "win32" ? ".exe" : ""}`;
  }
  return name.replace(/[^A-Za-z0-9._-]/g, "-");
}

export class SelfUpdater {
  readonly options: Required<
    Pick<SelfUpdaterOptions, "appName" | "manifestUrl" | "currentVersion" | "currentBuild">
  > &
    SelfUpdaterOptions;
  private readonly fetchImpl: FetchLike;
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: string;
  private readonly execPath: string;

  constructor(options: SelfUpdaterOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.execPath = options.execPath ?? process.execPath;
  }

  /** Fetch the manifest and compare builds (or versions when no build). */
  async check(): Promise<UpdateCheckResult> {
    const current = this.options.currentBuild || this.options.currentVersion;
    try {
      assertSecureUrl(this.options.manifestUrl);
      const response = await this.fetchImpl(this.options.manifestUrl, {
        signal: AbortSignal.timeout(8000),
        headers: { "cache-control": "no-cache" },
      });
      if (!response.ok) {
        throw new Error(`manifest HTTP ${response.status}`);
      }
      const manifest = (await response.json()) as UpdateManifest;
      if (!manifest || typeof manifest !== "object" || typeof manifest.version !== "string") {
        throw new Error("manifest is missing a string version");
      }
      if (!manifest.assets || typeof manifest.assets !== "object") {
        throw new Error("manifest is missing an assets map");
      }
      const key = assetKey(this.platform, process.arch === "arm64" ? "arm64" : "x64");
      const asset = manifest.assets[key];
      if (!asset) {
        return {
          ok: false,
          current,
          latest: "",
          updateAvailable: false,
          asset: null,
          code: "E_UPDATE_MANIFEST",
          error: `no asset published for ${key}`,
        };
      }
      const hasBuild = typeof asset.build === "string" && asset.build.length > 0;
      const latest = hasBuild ? String(asset.build) : manifest.version;
      const base = hasBuild ? this.options.currentBuild : this.options.currentVersion;
      const currentBuiltAt = this.options.currentBuiltAt;
      if (currentBuiltAt && asset.builtAt) {
        const currentMs = Date.parse(currentBuiltAt);
        const publishedMs = Date.parse(asset.builtAt);
        if (Number.isFinite(currentMs) && Number.isFinite(publishedMs) && currentMs > publishedMs) {
          return {
            ok: true,
            current,
            latest,
            updateAvailable: false,
            asset,
            reason: "the local build is newer than the published release",
          };
        }
      }
      return {
        ok: true,
        current,
        latest,
        updateAvailable: latest !== base,
        asset,
      };
    } catch (error) {
      return {
        ok: false,
        current,
        latest: "",
        updateAvailable: false,
        asset: null,
        code: error instanceof HelperError ? error.code : "E_UPDATE_MANIFEST",
        error: messageOf(error),
      };
    }
  }

  /** Download and verify this platform's asset while hashing. */
  async download(): Promise<UpdateDownloadResult> {
    const info = await this.check();
    if (!info.ok || !info.asset) {
      return {
        ok: false,
        code: info.code ?? "E_UPDATE_MANIFEST",
        error: info.error ?? "no update information",
      };
    }
    const asset = info.asset;
    try {
      assertSecureUrl(asset.url);
    } catch (error) {
      return { ok: false, code: "E_UPDATE_INSECURE_URL", error: messageOf(error) };
    }
    const dir = this.options.downloadsDir ?? join(homedir(), "Downloads");
    const name = looseFilename(asset.url, this.options.appName, info.latest, this.platform);
    const path = join(dir, name);
    const part = `${path}.part`;

    try {
      await mkdir(dir, { recursive: true });
    } catch (error) {
      return { ok: false, code: "E_UPDATE_DOWNLOAD", error: `could not create ${dir}: ${messageOf(error)}` };
    }

    let response: Response;
    try {
      response = await this.fetchImpl(asset.url, { signal: AbortSignal.timeout(600000) });
    } catch (error) {
      return { ok: false, code: "E_UPDATE_DOWNLOAD", error: messageOf(error) };
    }
    if (!response.ok || !response.body) {
      return { ok: false, code: "E_UPDATE_DOWNLOAD", error: `download HTTP ${response.status}` };
    }

    const hash = createHash("sha256");
    let bytes = 0;
    const hasher = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        hash.update(chunk);
        done(null, chunk);
      },
    });
    try {
      await pipeline(
        Readable.fromWeb(response.body as unknown as import("node:stream/web").ReadableStream),
        hasher,
        createWriteStream(part),
      );
    } catch (error) {
      await rm(part, { force: true });
      return { ok: false, code: "E_UPDATE_DOWNLOAD", error: messageOf(error) };
    }

    // Verify before the bytes are visible under the final name. A failed
    // download must leave neither `.part` nor a partial executable in place.
    const digest = hash.digest("hex");
    if (digest !== asset.sha256) {
      await rm(part, { force: true });
      return {
        ok: false,
        code: "E_UPDATE_CHECKSUM",
        error: `checksum mismatch (got ${digest.slice(0, 12)}…, expected ${asset.sha256.slice(0, 12)}…)`,
      };
    }
    if (typeof asset.size === "number" && bytes !== asset.size) {
      await rm(part, { force: true });
      return {
        ok: false,
        code: "E_UPDATE_CHECKSUM",
        error: `size mismatch (got ${bytes} bytes, expected ${asset.size})`,
      };
    }
    if (bytes === 0) {
      await rm(part, { force: true });
      return { ok: false, code: "E_UPDATE_DOWNLOAD", error: "download was empty" };
    }

    try {
      // Windows rename does not replace an existing file atomically.
      if (this.platform === "win32") await rm(path, { force: true });
      await rename(part, path);
    } catch (error) {
      await rm(part, { force: true });
      return { ok: false, code: "E_UPDATE_DOWNLOAD", error: messageOf(error) };
    }
    if (this.platform !== "win32") {
      try {
        await chmod(path, 0o755);
      } catch (error) {
        await rm(path, { force: true });
        return { ok: false, code: "E_UPDATE_DOWNLOAD", error: `chmod failed: ${messageOf(error)}` };
      }
    }
    let size = bytes;
    try {
      size = (await stat(path)).size;
    } catch {
      // bytes is authoritative if stat races with an antivirus lock.
    }
    return {
      ok: true,
      path,
      bytes: size,
      sha256: digest,
      build: info.latest,
    };
  }

  /**
   * Download, then start the verified helper to swap and relaunch.
   *
   * Refuses when the running executable is Node itself: a source checkout must
   * not replace the interpreter it is running on.
   */
  async apply(): Promise<UpdateApplyResult> {
    if (isNodeExecutable(this.execPath)) {
      return {
        ok: false,
        code: "E_UPDATE_SOURCE_CHECKOUT",
        error:
          "This process was started with node, not the packaged application, so it cannot replace itself. " +
          "Stop it and start the new build manually.",
      };
    }
    const downloaded = await this.download();
    if (!downloaded.ok || !downloaded.path) {
      return {
        ok: false,
        code: downloaded.code ?? "E_UPDATE_DOWNLOAD",
        error: downloaded.error ?? "download failed",
      };
    }
    const relaunch = this.options.relaunchArgs ?? storedRelaunchArgs(this.env, process.argv.slice(2), this.options.launchEnv);
    try {
      await spawnDetached(downloaded.path, [
        "apply-update",
        String(process.pid),
        this.execPath,
        "--relaunch",
        ...relaunch,
      ]);
    } catch (error) {
      return { ok: false, code: "E_UPDATE_APPLY", error: messageOf(error) };
    }
    return {
      ok: true,
      restarting: true,
      path: downloaded.path,
      target: this.execPath,
      build: downloaded.build,
    };
  }
}

export function createSelfUpdater(options: SelfUpdaterOptions): SelfUpdater {
  return new SelfUpdater(options);
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/** Spawn a detached child and wait for the OS to accept it (or fail). */
function spawnDetached(command: string, args: string[], cwd?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore", cwd });
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("spawn", onSpawn);
      child.off("error", onError);
      if (error) reject(error);
      else {
        child.unref();
        resolve();
      }
    };
    const onSpawn = (): void => finish();
    const onError = (error: Error): void => finish(error);
    const timer = setTimeout(() => finish(), 1500);
    child.once("spawn", onSpawn);
    child.once("error", onError);
  });
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

/**
 * Wait for `pid`, then replace `target` with the running helper binary.
 *
 * Sequence: move the verified helper to `.new` (rename, or copy + chmod + rm on
 * `EXDEV`), rename target -> `.old`, rename `.new` -> target, chmod. Any failure
 * after the target moves restores `.old`.
 */
export async function applyUpdateSwap(options: ApplyUpdateSwapOptions): Promise<ApplyUpdateSwapResult> {
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const waitMs = options.waitMs ?? 60000;
  const pollMs = options.pollMs ?? 200;
  const renameImpl = options.renameImpl ?? rename;
  const target = options.target;
  const backup = `${target}.old`;
  const next = `${target}.new`;

  if (!Number.isInteger(options.pid) || options.pid <= 0) {
    throw new HelperError("E_UPDATE_INVALID_PID", `invalid pid ${String(options.pid)}`);
  }
  const started = Date.now();
  while (pidAlive(options.pid)) {
    if (Date.now() - started >= waitMs) {
      throw new HelperError(
        "E_UPDATE_WAIT_TIMEOUT",
        `process ${options.pid} did not exit within ${waitMs}ms`,
      );
    }
    await sleep(pollMs);
  }

  let movedOld = false;
  try {
    try {
      await renameImpl(execPath, next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "EXDEV") throw error;
      // The downloaded helper and the target live on different filesystems.
      await copyFile(execPath, next);
      if (platform !== "win32") await chmod(next, 0o755);
      await rm(execPath, { force: true });
    }
    await rm(backup, { force: true });
    await rename(target, backup);
    movedOld = true;
    await rename(next, target);
    if (platform !== "win32") await chmod(target, 0o755);
  } catch (error) {
    if (movedOld) {
      try {
        await rename(backup, target);
      } catch {
        // The original remains at `.old`; the error message names it below.
      }
    }
    await rm(next, { force: true });
    throw new HelperError(
      "E_UPDATE_SWAP",
      `could not swap ${target} (backup: ${backup}): ${messageOf(error)}`,
      { cause: error },
    );
  }

  return { ok: true, backup };
}

/**
 * Entry point for the packaged binary's `apply-update <pid> <target>
 * [--relaunch ...]` verb. Returns a process exit code; never calls exit().
 */
export async function runApplyUpdateCli(
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  const relaunchAt = argv.indexOf("--relaunch");
  const positional = relaunchAt === -1 ? argv : argv.slice(0, relaunchAt);
  const relaunchArgs = relaunchAt === -1 ? [] : argv.slice(relaunchAt + 1);
  const pid = Number(positional[0]);
  const target = positional[1];
  if (!Number.isInteger(pid) || pid <= 0 || typeof target !== "string" || target.length === 0) {
    console.error("apply-update: usage: apply-update <pid> <target> [--relaunch ...args]");
    return 1;
  }
  try {
    const result = await applyUpdateSwap({ pid, target, relaunchArgs });
    console.error(`apply-update: replaced ${target} (backup ${result.backup})`);
  } catch (error) {
    const code = error instanceof HelperError ? error.code : "E_UPDATE_SWAP";
    console.error(`${code}: ${messageOf(error)}`);
    return 1;
  }
  try {
    await spawnDetached(target, relaunchArgs, process.cwd());
  } catch (error) {
    console.error(`E_UPDATE_APPLY: could not relaunch ${target}: ${messageOf(error)}`);
    return 1;
  }
  return 0;
}
