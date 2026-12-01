// SPDX-License-Identifier: MIT
// Cold-start bench: spawn a packaged binary, find its bound UI port from its
// output, and measure spawn -> first HTTP 200 with a non-trivial body.

import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
import { HelperError } from "./wasm-loader.js";

export interface ColdStartOptions {
  binary: string;
  args?: string[];
  runs?: number;
  budgetMs?: number;
  timeoutMs?: number;
  httpPath?: string;
  minBodyBytes?: number;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

export interface ColdStartRun {
  ms: number;
  url: string;
  bodyBytes: number;
}

export interface ColdStartMeasurement {
  runs: ColdStartRun[];
  median: number;
  budgetMs: number;
  pass: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

function parsePort(output: string, args: string[]): number | null {
  const url = /https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)/i.exec(output);
  if (url) return Number(url[1]);
  const labeled = /UI\s+on[^\n\r]*:(\d+)/i.exec(output);
  if (labeled) return Number(labeled[1]);
  // A fixed port is a valid fallback; `--port 0` must be discovered in output.
  const at = args.indexOf("--port");
  if (at !== -1) {
    const value = Number(args[at + 1]);
    if (Number.isInteger(value) && value > 0) return value;
  }
  return null;
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  const exited = once(child, "exit").then(() => true);
  const forced = sleep(2000).then(() => false);
  if (!(await Promise.race([exited, forced]))) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
    await Promise.race([once(child, "exit"), sleep(1000)]);
  }
}

interface ResolvedColdStart {
  binary: string;
  args: string[];
  runs: number;
  budgetMs: number;
  timeoutMs: number;
  httpPath: string;
  minBodyBytes: number;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

async function oneRun(options: ResolvedColdStart): Promise<ColdStartRun> {
  const started = performance.now();
  const child = spawn(options.binary, options.args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...(options.env ?? {}) },
    cwd: options.cwd,
  }) as ChildProcess;

  let output = "";
  let port: number | null = null;
  const watch = (chunk: Buffer | string): void => {
    output += String(chunk);
    if (port === null) port = parsePort(output, options.args);
  };
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", watch);
  child.stderr?.on("data", watch);

  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  child.once("error", () => {
    exited = true;
  });

  try {
    const deadline = started + options.timeoutMs;
    while (true) {
      if (port !== null) {
        const url = `http://127.0.0.1:${port}/`;
        const target = new URL(options.httpPath, url).toString();
        try {
          const response = await fetch(target, { signal: AbortSignal.timeout(1000) });
          if (response.ok) {
            const body = Buffer.from(await response.arrayBuffer());
            if (body.length > options.minBodyBytes) {
              const ms = performance.now() - started;
              return { ms, url, bodyBytes: body.length };
            }
          }
        } catch {
          // Not listening yet, or the request raced startup; keep polling.
        }
      }
      if (performance.now() > deadline) {
        throw new HelperError(
          "E_COLD_START_TIMEOUT",
          `no HTTP 200 with more than ${options.minBodyBytes} bytes within ${options.timeoutMs}ms. Output:\n${output}`,
        );
      }
      if (exited && port === null) {
        throw new HelperError(
          "E_COLD_START_PARSE",
          `binary exited before publishing a UI URL/port. Output:\n${output}`,
        );
      }
      await sleep(10);
    }
  } finally {
    await stop(child);
  }
}

/** Measure all runs without asserting the budget. */
export async function measureColdStart(options: ColdStartOptions): Promise<ColdStartMeasurement> {
  const resolved: ResolvedColdStart = {
    binary: options.binary,
    args: options.args ?? ["--no-open", "--port", "0"],
    runs: options.runs ?? 5,
    budgetMs: options.budgetMs ?? 350,
    timeoutMs: options.timeoutMs ?? 15000,
    httpPath: options.httpPath ?? "/",
    minBodyBytes: options.minBodyBytes ?? 1024,
    env: options.env,
    cwd: options.cwd,
  };
  if (!Number.isInteger(resolved.runs) || resolved.runs < 1) {
    throw new TypeError("runs must be a positive integer");
  }
  const results: ColdStartRun[] = [];
  for (let index = 0; index < resolved.runs; index += 1) {
    results.push(await oneRun(resolved));
  }
  const sorted = results.map((run) => run.ms).sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return {
    runs: results,
    median,
    budgetMs: resolved.budgetMs,
    pass: median <= resolved.budgetMs,
  };
}

/**
 * Measure and print a table, then throw `E_COLD_START_BUDGET` when the median
 * exceeds the budget. The budget is never adjusted silently.
 */
export async function assertColdStart(options: ColdStartOptions = { binary: "" }): Promise<ColdStartMeasurement> {
  if (!options.binary) throw new TypeError("assertColdStart needs a binary path");
  const result = await measureColdStart(options);
  console.log("cold start");
  console.log("  run | ms");
  console.log("  ----+--------");
  for (let index = 0; index < result.runs.length; index += 1) {
    console.log(`  ${String(index + 1).padStart(3)} | ${result.runs[index].ms.toFixed(1)}`);
  }
  console.log(`  median ${result.median.toFixed(1)} ms · budget ${result.budgetMs} ms · ${result.pass ? "PASS" : "FAIL"}`);
  if (!result.pass) {
    throw new HelperError(
      "E_COLD_START_BUDGET",
      `median cold start ${result.median.toFixed(1)}ms exceeds budget ${result.budgetMs}ms`,
    );
  }
  return result;
}
