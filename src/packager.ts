// SPDX-License-Identifier: MIT
// Single-file packaging with Node SEA. Bundles an entry with esbuild, embeds
// UI/core/extra assets, injects a launcher prelude that extracts them to a
// content-addressed cache, and injects the SEA blob with postject.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { chmod, copyFile, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { build } from "esbuild";
import { HelperError } from "./wasm-loader.js";

const require = createRequire(import.meta.url);
const SEA_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

export interface PackageAsset {
  name: string;
  path: string;
}

export interface PackageOptions {
  /** Application name; also the cache directory name. */
  app: string;
  /** Entry file bundled to CJS. */
  entry: string;
  /** UI directory served at runtime. Must contain index.html. */
  uiDir: string;
  /** Optional WASM core embedded as `core/core.wasm`. */
  core?: string;
  /** Output executable path. */
  out: string;
  /** Extra embedded assets, `name=path` or objects. */
  assets?: PackageAsset[] | Record<string, string>;
  /** Arguments used when the binary starts with no CLI arguments. */
  noArgsArgs?: string | string[];
  /** Browser-opener port when noArgsArgs omits --port. */
  defaultUiPort?: number;
  /** Modules esbuild must leave as runtime `require()` calls. */
  external?: string[];
  envCore?: string;
  envBuild?: string;
  envUi?: string;
  /** Environment variable that carries the original argv for update relaunch. */
  envLaunch?: string;
  log?: (message: string) => void;
}

export interface PackagePlan {
  app: string;
  entry: string;
  uiDir: string;
  core: string | null;
  out: string;
  uiFiles: string[];
  extraAssets: PackageAsset[];
  assetNames: string[];
  external: string[];
  envCore: string;
  envBuild: string;
  envUi: string;
  envLaunch: string;
  noArgsArgs: string[] | null;
  defaultUiPort: number;
  buildDate: string;
}

export interface PackageResult {
  ok: true;
  out: string;
  size: number;
  stamp: string;
  uiFiles: number;
  assets: number;
}

function fail(message: string, cause?: unknown): never {
  throw new HelperError("E_PACKAGE_INPUT", message, { cause });
}

function requireFile(label: string, path: string): string {
  const resolved = resolve(path);
  if (!existsSync(resolved) || !statSync(resolved).isFile()) {
    fail(`${label} not found: ${resolved}`);
  }
  return resolved;
}

function normalizeAssets(assets: PackageOptions["assets"]): PackageAsset[] {
  if (!assets) return [];
  const entries = Array.isArray(assets)
    ? assets
    : Object.entries(assets).map(([name, path]) => ({ name, path }));
  return entries.map((asset) => ({
    name: asset.name.replace(/\\/g, "/"),
    path: requireFile(`asset '${asset.name}'`, asset.path),
  }));
}

function assertAssetName(name: string): void {
  if (
    name.length === 0 ||
    name.startsWith("/") ||
    name.includes("\\") ||
    name.split("/").includes("..") ||
    name === "core/core.wasm" ||
    name.startsWith("ui/")
  ) {
    fail(`invalid asset name '${name}' (reserved or unsafe)`);
  }
}

function walkUi(root: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walkUi(root, relative));
    else if (entry.isFile() && !entry.name.endsWith(".map")) out.push(relative);
  }
  return out.sort();
}

/** Validate inputs and compute the deterministic asset plan. */
export function resolvePackagePlan(options: PackageOptions): PackagePlan {
  const app = options.app;
  if (typeof app !== "string" || !/^[A-Za-z0-9._-]+$/.test(app)) {
    fail(`invalid app name '${String(app)}' (letters, digits, dot, underscore, hyphen)`);
  }
  const entry = requireFile("entry", options.entry);
  const uiDir = resolve(options.uiDir);
  if (!existsSync(uiDir) || !statSync(uiDir).isDirectory()) fail(`ui directory not found: ${uiDir}`);
  if (!existsSync(join(uiDir, "index.html"))) fail(`ui directory has no index.html: ${uiDir}`);
  const core = options.core === undefined ? null : requireFile("core", options.core);
  const out = resolve(options.out);
  const uiFiles = walkUi(uiDir);
  if (uiFiles.length === 0) fail(`ui directory is empty: ${uiDir}`);

  const extraAssets = normalizeAssets(options.assets);
  const seen = new Set<string>();
  for (const asset of extraAssets) {
    assertAssetName(asset.name);
    if (seen.has(asset.name)) fail(`duplicate asset name '${asset.name}'`);
    seen.add(asset.name);
  }

  const assetNames = [
    ...uiFiles.map((file) => `ui/${file}`),
    ...(core === null ? [] : ["core/core.wasm"]),
    ...extraAssets.map((a) => a.name),
  ].sort();
  const noArgsArgs =
    options.noArgsArgs === undefined
      ? null
      : typeof options.noArgsArgs === "string"
        ? splitArgs(options.noArgsArgs)
        : [...options.noArgsArgs];

  return {
    app,
    entry,
    uiDir,
    core,
    out,
    uiFiles,
    extraAssets,
    assetNames,
    external: options.external ? [...options.external] : [],
    envCore: options.envCore ?? "SURE_APP_CORE_WASM",
    envBuild: options.envBuild ?? "SURE_APP_BUILD",
    envUi: options.envUi ?? "SURE_APP_UI_DIR",
    envLaunch: options.envLaunch ?? "SURE_APP_LAUNCH_ARGS",
    noArgsArgs,
    defaultUiPort: options.defaultUiPort ?? 8788,
    buildDate: new Date().toISOString(),
  };
}

/** Whitespace split with single/double quote support (no shell expansion). */
export function splitArgs(input: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current.length > 0) {
        out.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (current.length > 0) out.push(current);
  return out;
}

function assetContents(plan: PackagePlan): Map<string, Buffer> {
  const contents = new Map<string, Buffer>();
  for (const file of plan.uiFiles) {
    contents.set(`ui/${file}`, readFileSync(join(plan.uiDir, file)));
  }
  if (plan.core !== null) contents.set("core/core.wasm", readFileSync(plan.core));
  for (const asset of plan.extraAssets) {
    contents.set(asset.name, readFileSync(asset.path));
  }
  return contents;
}

function entryDigest(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

/** Same algorithm the launcher prelude runs: names + bytes, then entry hash. */
export function computeStamp(plan: PackagePlan, contents: Map<string, Buffer>, entryHash: string): string {
  const hash = createHash("sha256");
  for (const name of plan.assetNames) {
    const bytes = contents.get(name);
    if (!bytes) fail(`missing planned asset '${name}'`);
    hash.update(name);
    hash.update(bytes);
  }
  hash.update(entryHash);
  return hash.digest("hex").slice(0, 16);
}

function prelude(plan: PackagePlan, entryHash: string): string {
  const values = {
    app: plan.app,
    envCore: plan.envCore,
    envBuild: plan.envBuild,
    envUi: plan.envUi,
    envLaunch: plan.envLaunch,
    hasCore: plan.core !== null,
    assetNames: plan.assetNames,
    entryHash,
    noArgsArgs: plan.noArgsArgs,
  };
  return `// ---- sure-wasm-helper launcher (SEA only) ----
if (require("node:sea").isSea()) {
  const fs = require("node:fs");
  const path = require("node:path");
  const os = require("node:os");
  const { spawn } = require("node:child_process");
  const { createHash } = require("node:crypto");
  const sea = require("node:sea");
  const CONFIG = ${JSON.stringify(values)};

  const hash = createHash("sha256");
  for (const name of CONFIG.assetNames) {
    hash.update(name);
    hash.update(Buffer.from(sea.getAsset(name)));
  }
  hash.update(CONFIG.entryHash);
  const stamp = hash.digest("hex").slice(0, 16);
  process.env[CONFIG.envBuild] = stamp;

  const base = process.platform === "win32"
    ? (process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"))
    : (process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"));
  const uiDir = path.join(base, CONFIG.app, "ui-" + stamp);
  const corePath = path.join(uiDir, "core.wasm");
  const required = CONFIG.hasCore ? ["index.html", "core.wasm"] : ["index.html"];
  const complete = (dir) => required.every((name) => fs.existsSync(path.join(dir, name)));
  const relativeOf = (name) =>
    name === "core/core.wasm" ? "core.wasm" : name.startsWith("ui/") ? name.slice(3) : name;

  if (!complete(uiDir)) {
    const tmp = uiDir + ".tmp-" + process.pid;
    fs.rmSync(tmp, { recursive: true, force: true });
    try {
      fs.mkdirSync(tmp, { recursive: true });
      for (const name of CONFIG.assetNames) {
        const target = path.join(tmp, relativeOf(name));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, Buffer.from(sea.getAsset(name)));
      }
      fs.mkdirSync(path.dirname(uiDir), { recursive: true });
      try {
        fs.renameSync(tmp, uiDir);
      } catch (error) {
        // Another process may have completed the same content-addressed cache
        // first. Accept it only when it is complete; never leave the temp dir.
        if (complete(uiDir)) {
          fs.rmSync(tmp, { recursive: true, force: true });
        } else {
          // A stale partial cache from an interrupted older run: remove it and
          // retry the swap. The new directory is already fully written.
          fs.rmSync(uiDir, { recursive: true, force: true });
          try {
            fs.renameSync(tmp, uiDir);
          } catch (second) {
            fs.rmSync(tmp, { recursive: true, force: true });
            if (!complete(uiDir)) throw second;
          }
        }
      }
    } catch (error) {
      fs.rmSync(tmp, { recursive: true, force: true });
      if (!complete(uiDir)) fs.rmSync(uiDir, { recursive: true, force: true });
      throw error;
    }
  }

  process.env[CONFIG.envUi] = uiDir;
  if (CONFIG.hasCore) process.env[CONFIG.envCore] = corePath;

  const args = process.argv.slice(2);
  process.env[CONFIG.envLaunch] = JSON.stringify(args);
  if (args.length === 0 && CONFIG.noArgsArgs) {
    const rewritten = CONFIG.noArgsArgs.map((arg) => arg.split("{uiDir}").join(uiDir));
    process.argv = [process.argv[0], process.argv[1], ...rewritten];
    if (!rewritten.includes("--no-open")) {
      setTimeout(() => {
        const url = "http://127.0.0.1:" + (rewritten.includes("--port") ? rewritten[rewritten.indexOf("--port") + 1] : String(CONFIG.defaultUiPort)) + "/";
        const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
        const argv = process.platform === "win32" ? ["/c", "start", "", url] : [url];
        try {
          spawn(command, argv, { detached: true, stdio: "ignore" }).unref();
        } catch {
          // Opening a browser is a courtesy; failing to is not fatal.
        }
      }, 500).unref();
    }
  }
}
// ---- end launcher ----------------------------
`;
}

function seaConfigPath(work: string): string {
  return join(work, "sea-config.json");
}

/** Package one executable. Exported for tests; the CLI is a thin wrapper. */
export async function packageApp(options: PackageOptions): Promise<PackageResult> {
  const plan = resolvePackagePlan(options);
  const log = options.log ?? ((): void => {});
  const contents = assetContents(plan);
  const work = await mkdtemp(join(tmpdir(), "sure-pack-"));

  try {
    // Build without the prelude so the entry hash is stable and the final
    // bundle is prelude + code, with the hash covering the code.
    const built = await build({
      entryPoints: [plan.entry],
      bundle: true,
      write: false,
      platform: "node",
      format: "cjs",
      target: "node22",
      logLevel: "warning",
      external: plan.external,
      define: { "import.meta.url": "__seaImportMetaUrl" },
      banner: {
        js: `const __seaImportMetaUrl = require("node:url").pathToFileURL(process.execPath).href;`,
      },
    });
    const output = built.outputFiles?.[0];
    if (!output) throw new HelperError("E_PACKAGE_BUILD", "esbuild produced no output");
    const code = new TextDecoder().decode(output.contents);
    const hash = entryDigest(code);
    const stamp = computeStamp(plan, contents, hash);

    const bundle = join(work, "entry.cjs");
    writeFileSync(bundle, prelude(plan, hash) + code);

    const assets: Record<string, string> = {};
    for (const file of plan.uiFiles) assets[`ui/${file}`] = join(plan.uiDir, file);
    if (plan.core !== null) assets["core/core.wasm"] = plan.core;
    for (const asset of plan.extraAssets) assets[asset.name] = asset.path;

    const config = seaConfigPath(work);
    const blob = join(work, "prep.blob");
    writeFileSync(
      config,
      JSON.stringify(
        {
          main: bundle,
          output: blob,
          disableExperimentalSEAWarning: true,
          assets,
        },
        null,
        2,
      ),
    );

    try {
      execFileSync(process.execPath, ["--experimental-sea-config", config], { stdio: "inherit" });
    } catch (error) {
      throw new HelperError("E_PACKAGE_BUILD", `node --experimental-sea-config failed: ${String(error)}`, {
        cause: error,
      });
    }

    mkdirSync(dirname(plan.out), { recursive: true });
    rmSync(plan.out, { force: true });
    await copyFile(process.execPath, plan.out);

    const postjectCli = join(dirname(require.resolve("postject/package.json")), "dist", "cli.js");
    try {
      execFileSync(
        process.execPath,
        [postjectCli, plan.out, "NODE_SEA_BLOB", blob, "--sentinel-fuse", SEA_FUSE],
        { stdio: "inherit" },
      );
    } catch (error) {
      throw new HelperError("E_PACKAGE_BUILD", `postject failed: ${String(error)}`, { cause: error });
    }
    if (process.platform !== "win32") await chmod(plan.out, 0o755);

    const size = statSync(plan.out).size;
    log(`packaged ${plan.out} (${(size / 1024 / 1024).toFixed(1)} MB, ui-${stamp})`);
    return {
      ok: true,
      out: plan.out,
      size,
      stamp,
      uiFiles: plan.uiFiles.length,
      assets: Object.keys(assets).length,
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

interface CliOptions extends Partial<PackageOptions> {
  config?: string;
}

function takeValue(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined) fail(`${flag} needs a value`);
  return value;
}

/** Parse CLI flags into PackageOptions, optionally seeded by --config JSON. */
export function parsePackageCli(argv: string[]): PackageOptions {
  let options: CliOptions = {};
  const configAt = argv.indexOf("--config");
  if (configAt !== -1) {
    const configPath = resolve(takeValue(argv, configAt, "--config"));
    if (!existsSync(configPath)) fail(`config not found: ${configPath}`);
    try {
      options = JSON.parse(readFileSync(configPath, "utf8")) as CliOptions;
    } catch (error) {
      fail(`could not parse ${configPath}: ${String(error)}`);
    }
  }

  const assets: PackageAsset[] = [];
  if (Array.isArray(options.assets)) assets.push(...options.assets);
  else if (options.assets && typeof options.assets === "object") {
    for (const [name, path] of Object.entries(options.assets)) assets.push({ name, path });
  }
  const external: string[] = Array.isArray(options.external) ? [...options.external] : [];

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    switch (flag) {
      case "--config":
        index += 1;
        break;
      case "--app":
        options.app = takeValue(argv, index, flag);
        index += 1;
        break;
      case "--entry":
        options.entry = takeValue(argv, index, flag);
        index += 1;
        break;
      case "--ui-dir":
        options.uiDir = takeValue(argv, index, flag);
        index += 1;
        break;
      case "--core":
        options.core = takeValue(argv, index, flag);
        index += 1;
        break;
      case "--out":
        options.out = takeValue(argv, index, flag);
        index += 1;
        break;
      case "--no-args-args":
        options.noArgsArgs = takeValue(argv, index, flag);
        index += 1;
        break;
      case "--env-core":
        options.envCore = takeValue(argv, index, flag);
        index += 1;
        break;
      case "--env-build":
        options.envBuild = takeValue(argv, index, flag);
        index += 1;
        break;
      case "--env-ui":
        options.envUi = takeValue(argv, index, flag);
        index += 1;
        break;
      case "--env-launch":
        options.envLaunch = takeValue(argv, index, flag);
        index += 1;
        break;
      case "--asset": {
        const pair = takeValue(argv, index, flag);
        const at = pair.indexOf("=");
        if (at <= 0 || at === pair.length - 1) fail(`--asset needs name=path, got '${pair}'`);
        assets.push({ name: pair.slice(0, at), path: pair.slice(at + 1) });
        index += 1;
        break;
      }
      case "--external":
        external.push(takeValue(argv, index, flag));
        index += 1;
        break;
      case "--default-ui-port": {
        const port = Number(takeValue(argv, index, flag));
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          fail("--default-ui-port must be 1-65535");
        }
        options.defaultUiPort = port;
        index += 1;
        break;
      }
      default:
        fail(`unknown argument '${flag}'`);
    }
  }

  if (assets.length > 0) options.assets = assets;
  if (external.length > 0) options.external = external;
  if (
    typeof options.app !== "string" ||
    typeof options.entry !== "string" ||
    typeof options.uiDir !== "string" ||
    typeof options.out !== "string"
  ) {
    fail("need --app, --entry, --ui-dir and --out (or --config)");
  }
  return options as PackageOptions;
}

const USAGE = `usage: sure-pack --app <name> --entry <file> --ui-dir <dir> --out <file>
       [--core <wasm>] [--asset name=path]... [--external <module>]...
       [--default-ui-port <n>]
       [--no-args-args "serve --ui"]
       [--env-core NAME] [--env-build NAME] [--env-ui NAME] [--env-launch NAME]
       [--config sure-pack.json]`;

/** CLI entry point. Returns an exit code; never calls process.exit. */
export async function runSurePackCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  try {
    const result = await packageApp(parsePackageCli(argv));
    console.log(`packaged ${result.out}`);
    console.log(
      `  ${(result.size / 1024 / 1024).toFixed(1)} MB · ${result.uiFiles} UI files · ${result.assets} assets · ui-${result.stamp}`,
    );
    console.log(`  run with no arguments to start the application`);
    return 0;
  } catch (error) {
    const code = error instanceof HelperError ? error.code : "E_PACKAGE_BUILD";
    console.error(`${code}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

/** Exported for the packaged binary's own `--version` diagnostics. */
export const packagerVersion = "0.1.4";

/** Exported for callers that need the default executable suffix. */
export function defaultExecutableName(app: string, platform = process.platform): string {
  return `${basename(app)}${platform === "win32" ? ".exe" : ""}`;
}
