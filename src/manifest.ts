// SPDX-License-Identifier: MIT
// Release-manifest build and merge for the GitHub release channel. No product
// name, repository, or path is baked in: the caller supplies every value.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { HelperError } from "./wasm-loader.js";
import type { UpdateAsset, UpdateManifest } from "./updater.js";

export interface ReleaseManifestOptions {
  /** Built executable to describe. */
  binary: string;
  /** Manifest file to write. */
  out: string;
  /** Release tag, e.g. `v0.3.14`. */
  tag: string;
  /** GitHub `owner/repo`. */
  repo: string;
  /** Semantic version recorded in the manifest. */
  version: string;
  /** `process.platform`-style platform key (linux, win32, darwin). */
  platform: string;
  /** `process.arch`-style architecture key (x64, arm64). */
  arch: string;
  /** Asset basename in the release; defaults to the binary basename. */
  assetName?: string;
  /** Build stamp; defaults to parsing `<binary> --version`. */
  build?: string;
  /** ISO timestamp; defaults to now. */
  released?: string;
  /** Asset URL override (loopback URLs only with `allowLoopback`). */
  url?: string;
  /** Permit `http://127.0.0.1` / `http://localhost` URLs for tests. */
  allowLoopback?: boolean;
}

export interface MergeManifestOptions {
  allowLoopback?: boolean;
}

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TAG_PATTERN = /^[A-Za-z0-9._+-]+$/;
const VERSION_PATTERN = /^[A-Za-z0-9._+-]+$/;
const PLATFORM_PATTERN = /^[a-z0-9]+$/;
const ASSET_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const BUILD_PATTERN = /^[0-9a-f]+$/i;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function fail(code: string, message: string): never {
  throw new HelperError(code, message);
}

function assertLoopback(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "http:" &&
      (url.hostname === "127.0.0.1" ||
        url.hostname === "localhost" ||
        url.hostname === "[::1]" ||
        url.hostname === "::1")
    );
  } catch {
    return false;
  }
}

function assertUrl(value: string, allowLoopback: boolean, where: string): void {
  if (value.length === 0 || CONTROL_CHARS.test(value) || /\s/.test(value)) {
    fail("E_RELEASE_URL", `${where} must not contain whitespace or control characters`);
  }
  if (value.startsWith("https://")) return;
  if (allowLoopback && assertLoopback(value)) return;
  fail(
    "E_RELEASE_URL",
    `${where} must start with https://${allowLoopback ? " (or a loopback http:// URL)" : ""}`,
  );
}

function assertRepo(repo: string): void {
  if (!REPO_PATTERN.test(repo) || repo.split("/").some((part) => part === "." || part === "..")) {
    fail("E_RELEASE_ARG", `repo must be owner/repo, got '${repo}'`);
  }
}

function assertTag(tag: string): void {
  if (!TAG_PATTERN.test(tag) || tag.startsWith("-") || tag.includes("..")) {
    fail("E_RELEASE_ARG", `tag is not a safe release tag: '${tag}'`);
  }
}

function assertVersion(version: string): void {
  if (!VERSION_PATTERN.test(version)) {
    fail("E_RELEASE_ARG", `version is not safe: '${version}'`);
  }
}

function assertTimestamp(value: string, where: string): void {
  if (Number.isNaN(Date.parse(value))) {
    fail("E_RELEASE_ARG", `${where} is not an ISO timestamp: '${value}'`);
  }
}

function readBuild(binary: string, override?: string): string {
  if (override !== undefined) {
    if (!BUILD_PATTERN.test(override)) {
      fail("E_RELEASE_BUILD", `build override must be hex, got '${override}'`);
    }
    return override.toLowerCase();
  }
  let line: string;
  try {
    line = execFileSync(binary, ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    fail(
      "E_RELEASE_BUILD",
      `could not run '${binary} --version': ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const match = /\(build ([0-9a-f]+)\)/i.exec(line);
  if (match === null) {
    fail("E_RELEASE_BUILD", `'${binary} --version' did not report a build stamp: ${line}`);
  }
  return match[1].toLowerCase();
}

function assertAsset(asset: UpdateAsset, where: string, allowLoopback: boolean): void {
  if (typeof asset.url !== "string") fail("E_RELEASE_MANIFEST", `${where} has no url`);
  assertUrl(asset.url, allowLoopback, `${where} url`);
  if (typeof asset.sha256 !== "string" || !SHA256_PATTERN.test(asset.sha256)) {
    fail("E_RELEASE_MANIFEST", `${where} sha256 must be 64 lowercase hex characters`);
  }
  if (asset.size !== undefined && (!Number.isInteger(asset.size) || asset.size <= 0)) {
    fail("E_RELEASE_MANIFEST", `${where} size must be a positive integer`);
  }
  if (asset.build !== undefined && !BUILD_PATTERN.test(asset.build)) {
    fail("E_RELEASE_MANIFEST", `${where} build must be hex`);
  }
  if (asset.builtAt !== undefined) assertTimestamp(asset.builtAt, `${where} builtAt`);
}

/** Build one platform fragment and write it to `out`. Returns the manifest. */
export function buildReleaseManifestFragment(options: ReleaseManifestOptions): UpdateManifest {
  const binary = resolve(options.binary);
  const out = resolve(options.out);
  const tag = options.tag;
  const repo = options.repo;
  const version = options.version;
  const platform = options.platform;
  const arch = options.arch;
  const allowLoopback = options.allowLoopback === true;

  if (binary === resolve(".")) fail("E_RELEASE_ARG", "binary is required");
  assertTag(tag);
  assertRepo(repo);
  assertVersion(version);
  if (!PLATFORM_PATTERN.test(platform)) fail("E_RELEASE_ARG", `platform is not safe: '${platform}'`);
  if (!PLATFORM_PATTERN.test(arch)) fail("E_RELEASE_ARG", `arch is not safe: '${arch}'`);

  const assetName = options.assetName ?? basename(binary);
  if (!ASSET_NAME_PATTERN.test(assetName)) {
    fail("E_RELEASE_ARG", `assetName is not safe: '${assetName}'`);
  }

  let size: number;
  try {
    size = statSync(binary).size;
  } catch (error) {
    fail(
      "E_RELEASE_ARG",
      `could not stat binary '${binary}': ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (size <= 0) fail("E_RELEASE_ARG", `binary is empty: '${binary}'`);

  const released = options.released ?? new Date().toISOString();
  assertTimestamp(released, "released");

  const url =
    options.url ?? `https://github.com/${repo}/releases/download/${tag}/${assetName}`;
  assertUrl(url, allowLoopback, "asset url");

  const build = readBuild(binary, options.build);
  const sha256 = createHash("sha256").update(readFileSync(binary)).digest("hex");

  const asset: UpdateAsset = {
    build,
    url,
    sha256,
    size,
    builtAt: released,
  };
  const manifest: UpdateManifest = {
    version,
    released,
    assets: { [`${platform}-${arch}`]: asset },
  };

  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** Merge platform fragments; rejects duplicate keys and version drift. */
export function mergeReleaseManifests(
  fragments: readonly UpdateManifest[],
  options: MergeManifestOptions = {},
): UpdateManifest {
  if (fragments.length === 0) {
    fail("E_RELEASE_MANIFEST", "no manifest fragments supplied");
  }
  const allowLoopback = options.allowLoopback === true;
  let version = "";
  let released = "";
  const assets: Record<string, UpdateAsset> = {};

  for (const [index, fragment] of fragments.entries()) {
    if (typeof fragment.version !== "string" || fragment.version.length === 0) {
      fail("E_RELEASE_MANIFEST", `fragment ${index + 1} has no version`);
    }
    assertVersion(fragment.version);
    if (version === "") version = fragment.version;
    else if (fragment.version !== version) {
      fail(
        "E_RELEASE_MANIFEST",
        `fragment ${index + 1} is ${fragment.version}, expected ${version}`,
      );
    }
    if (fragment.released !== undefined) {
      assertTimestamp(fragment.released, `fragment ${index + 1} released`);
      if (fragment.released > released) released = fragment.released;
    }
    if (fragment.assets === null || typeof fragment.assets !== "object") {
      fail("E_RELEASE_MANIFEST", `fragment ${index + 1} has no assets`);
    }
    for (const [key, asset] of Object.entries(fragment.assets)) {
      if (key.length === 0) fail("E_RELEASE_MANIFEST", `fragment ${index + 1} has an empty key`);
      if (Object.prototype.hasOwnProperty.call(assets, key)) {
        fail("E_RELEASE_MANIFEST", `duplicate asset key '${key}' across fragments`);
      }
      assertAsset(asset, key, allowLoopback);
      assets[key] = asset;
    }
  }

  if (Object.keys(assets).length === 0) {
    fail("E_RELEASE_MANIFEST", "no assets in the supplied fragments");
  }
  return released === "" ? { version, assets } : { version, released, assets };
}

const USAGE = `usage:
  sure-manifest fragment --binary <file> --out <file> --version <semver>
      --tag <vX.Y.Z> --repo <owner/repo> --platform <key> --arch <key>
      [--asset-name <name>] [--build <hex>] [--released <iso>]
      [--url <url>] [--allow-loopback]
  sure-manifest merge --out <file> [--allow-loopback] <fragment>...`;

function takeValue(argv: string[], index: number): string {
  const value = argv[index];
  if (value === undefined) fail("E_RELEASE_ARG", `missing value for ${argv[index - 1]}`);
  return value;
}

function flagValue(argv: string[], name: string): string | undefined {
  const at = argv.indexOf(`--${name}`);
  return at === -1 ? undefined : takeValue(argv, at + 1);
}

/** CLI entry point. Returns an exit code; never calls process.exit. */
export function runSureManifestCli(argv: string[] = process.argv.slice(2)): number {
  const [command, ...rest] = argv;
  if (command === "--help" || command === "-h" || command === undefined) {
    console.log(USAGE);
    return 0;
  }
  try {
    if (command === "fragment") {
      const out = flagValue(rest, "out");
      const binary = flagValue(rest, "binary");
      const version = flagValue(rest, "version");
      const tag = flagValue(rest, "tag");
      const repo = flagValue(rest, "repo");
      const platform = flagValue(rest, "platform");
      const arch = flagValue(rest, "arch");
      if (!out || !binary || !version || !tag || !repo || !platform || !arch) {
        fail(
          "E_RELEASE_ARG",
          "fragment needs --binary, --out, --version, --tag, --repo, --platform and --arch",
        );
      }
      const manifest = buildReleaseManifestFragment({
        binary,
        out,
        version,
        tag,
        repo,
        platform,
        arch,
        assetName: flagValue(rest, "asset-name"),
        build: flagValue(rest, "build"),
        released: flagValue(rest, "released"),
        url: flagValue(rest, "url"),
        allowLoopback: rest.includes("--allow-loopback"),
      });
      const key = `${platform}-${arch}`;
      const asset = manifest.assets[key];
      console.log(
        `release-manifest: ${basename(out)} · ${version} · ${key} · build ${asset.build ?? "?"} · ${asset.size} B · ${asset.sha256.slice(0, 12)}…`,
      );
      return 0;
    }
    if (command === "merge") {
      let out = "dist/latest.json";
      let allowLoopback = false;
      const files: string[] = [];
      for (let index = 0; index < rest.length; index += 1) {
        const value = rest[index];
        if (value === "--out") {
          index += 1;
          out = takeValue(rest, index);
          continue;
        }
        if (value === "--allow-loopback") {
          allowLoopback = true;
          continue;
        }
        if (value.startsWith("--")) fail("E_RELEASE_ARG", `unknown argument '${value}'`);
        files.push(value);
      }
      if (files.length === 0) fail("E_RELEASE_ARG", "merge needs at least one fragment");
      const fragments = files.map((file) => {
        try {
          return JSON.parse(readFileSync(file, "utf8")) as UpdateManifest;
        } catch (error) {
          return fail(
            "E_RELEASE_MANIFEST",
            `could not read ${file}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      });
      const merged = mergeReleaseManifests(fragments, { allowLoopback });
      mkdirSync(dirname(resolve(out)), { recursive: true });
      writeFileSync(resolve(out), `${JSON.stringify(merged, null, 2)}\n`);
      console.log(
        `release-manifest: merged ${files.length} fragment(s) · ${Object.keys(merged.assets).join(", ")}`,
      );
      return 0;
    }
    fail("E_RELEASE_ARG", `unknown command '${command}'`);
  } catch (error) {
    const code = error instanceof HelperError ? error.code : "E_RELEASE_MANIFEST";
    console.error(`${code}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
