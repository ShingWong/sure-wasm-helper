// SPDX-License-Identifier: MIT
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import {
  mkdir,
  mkdtemp,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeStamp,
  defaultExecutableName,
  packagerVersion,
  parsePackageCli,
  resolvePackagePlan,
  runSurePackCli,
  splitArgs,
} from "../dist/packager.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const entry = join(root, "fixtures", "synthetic-app", "entry.ts");
const uiDir = join(root, "fixtures", "synthetic-app", "ui");
const core = join(root, "fixtures", "synthetic-core.wasm");
const out = join(root, "test", ".tmp", "plan-only");

test("packagerVersion matches package.json", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(packagerVersion, pkg.version);
});

test("package plan collects UI, core and extra assets with env defaults", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sure-packager-assets-"));
  const note = join(dir, "note.txt");
  await writeFile(note, "hello");

  const plan = resolvePackagePlan({
    app: "synthetic",
    entry,
    uiDir,
    core,
    out,
    assets: { "extra/note.txt": note },
    noArgsArgs: 'serve --ui --ui-dir "{uiDir}"',
  });

  assert.equal(plan.app, "synthetic");
  assert.deepEqual(plan.uiFiles, ["index.html"]);
  assert.deepEqual(plan.assetNames, ["core/core.wasm", "extra/note.txt", "ui/index.html"]);
  assert.deepEqual(plan.noArgsArgs, ["serve", "--ui", "--ui-dir", "{uiDir}"]);
  assert.equal(plan.envCore, "SURE_APP_CORE_WASM");
  assert.equal(plan.envBuild, "SURE_APP_BUILD");
  assert.equal(plan.envUi, "SURE_APP_UI_DIR");
  assert.equal(plan.defaultUiPort, 8788);
  const custom = resolvePackagePlan({
    app: "synthetic",
    entry,
    uiDir,
    out,
    defaultUiPort: 9123,
  });
  assert.equal(custom.defaultUiPort, 9123);
});

test("CLI accepts a configurable default UI port", () => {
  const options = parsePackageCli([
    "--app", "synthetic", "--entry", entry, "--ui-dir", uiDir, "--out", out,
    "--default-ui-port", "9123",
  ]);
  assert.equal(options.defaultUiPort, 9123);
});

test("computeStamp is deterministic and changes with the entry hash", async () => {
  const plan = resolvePackagePlan({ app: "synthetic", entry, uiDir, core, out });
  const contents = new Map([
    ["ui/index.html", Buffer.from("ui")],
    ["core/core.wasm", Buffer.from("wasm")],
  ]);
  const first = computeStamp(plan, contents, "a".repeat(64));
  const second = computeStamp(plan, contents, "a".repeat(64));
  const third = computeStamp(plan, contents, "b".repeat(64));
  assert.equal(first, second);
  assert.notEqual(first, third);
  assert.match(first, /^[0-9a-f]{16}$/);
});

test("CLI flags parse into package options and assets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sure-packager-cli-"));
  const note = join(dir, "note.txt");
  await writeFile(note, "hello");
  const options = parsePackageCli([
    "--app",
    "synthetic",
    "--entry",
    entry,
    "--ui-dir",
    uiDir,
    "--core",
    core,
    "--out",
    out,
    "--asset",
    `extra/note.txt=${note}`,
    "--no-args-args",
    "serve --ui",
    "--env-core",
    "APP_CORE",
    "--env-build",
    "APP_BUILD",
    "--env-ui",
    "APP_UI",
  ]);
  assert.equal(options.app, "synthetic");
  assert.equal(options.envCore, "APP_CORE");
  assert.equal(options.envBuild, "APP_BUILD");
  assert.equal(options.envUi, "APP_UI");
  assert.deepEqual(options.assets, [{ name: "extra/note.txt", path: note }]);
});

test("reserved asset names and bad app names are rejected", () => {
  assert.throws(
    () =>
      resolvePackagePlan({
        app: "bad name",
        entry,
        uiDir,
        core,
        out,
      }),
    (error) => error.code === "E_PACKAGE_INPUT",
  );
  assert.throws(
    () =>
      resolvePackagePlan({
        app: "synthetic",
        entry,
        uiDir,
        core,
        out,
        assets: { "ui/index.html": entry },
      }),
    (error) => error.code === "E_PACKAGE_INPUT",
  );
});

test("splitArgs keeps quoted values and empty input", () => {
  assert.deepEqual(splitArgs('serve --ui --ui-dir "/tmp/a b"'), [
    "serve",
    "--ui",
    "--ui-dir",
    "/tmp/a b",
  ]);
  assert.deepEqual(splitArgs("   "), []);
});

test("a package plan can omit the core entirely", () => {
  const plan = resolvePackagePlan({ app: "synthetic", entry, uiDir, out });
  assert.equal(plan.core, null);
  assert.deepEqual(plan.assetNames, ["ui/index.html"]);
  assert.match(
    computeStamp(plan, new Map([["ui/index.html", Buffer.from("ui")]]), "a".repeat(64)),
    /^[0-9a-f]{16}$/,
  );

  const options = parsePackageCli([
    "--app",
    "synthetic",
    "--entry",
    entry,
    "--ui-dir",
    uiDir,
    "--out",
    out,
  ]);
  assert.equal(options.core, undefined);
});

test("external modules round-trip through the plan and CLI", () => {
  const plan = resolvePackagePlan({
    app: "synthetic",
    entry,
    uiDir,
    core,
    out,
    external: ["left-pad", "./plugin.mjs"],
  });
  assert.deepEqual(plan.external, ["left-pad", "./plugin.mjs"]);

  const options = parsePackageCli([
    "--app",
    "synthetic",
    "--entry",
    entry,
    "--ui-dir",
    uiDir,
    "--out",
    out,
    "--external",
    "left-pad",
    "--external",
    "./plugin.mjs",
  ]);
  assert.deepEqual(options.external, ["left-pad", "./plugin.mjs"]);
});

test("the SEA prelude repairs a partial cache and reuses a complete one", { timeout: 240000 }, async () => {
  const tmp = join(root, "test", ".tmp", "cache-atomic");
  const cache = join(tmp, "cache");
  const binary = join(tmp, "sure-synthetic-cache");
  await rm(tmp, { recursive: true, force: true });
  await mkdir(tmp, { recursive: true });

  const code = await runSurePackCli([
    "--app",
    "sure-synthetic",
    "--entry",
    join(root, "fixtures", "synthetic-app", "entry.ts"),
    "--ui-dir",
    join(root, "fixtures", "synthetic-app", "ui"),
    "--core",
    join(root, "fixtures", "synthetic-core.wasm"),
    "--out",
    binary,
  ]);
  assert.equal(code, 0);

  const env = { ...process.env, XDG_CACHE_HOME: cache };
  execFileSync(binary, ["--version"], { env, encoding: "utf8" });

  const appDir = join(cache, "sure-synthetic");
  const uiDirs = readdirSync(appDir).filter((name) => name.startsWith("ui-"));
  assert.equal(uiDirs.length, 1);
  const uiDir = join(appDir, uiDirs[0]);
  assert.equal(existsSync(join(uiDir, "index.html")), true);
  assert.equal(existsSync(join(uiDir, "core.wasm")), true);
  assert.equal(readdirSync(appDir).some((name) => name.includes(".tmp-")), false);

  // A partial cache (missing index.html, stray bytes) is replaced wholesale.
  await rm(join(uiDir, "index.html"));
  await writeFile(join(uiDir, "stray.txt"), "partial");
  execFileSync(binary, ["--version"], { env, encoding: "utf8" });
  assert.equal(existsSync(join(uiDir, "index.html")), true);
  assert.equal(existsSync(join(uiDir, "core.wasm")), true);
  assert.equal(existsSync(join(uiDir, "stray.txt")), false);
  assert.equal(readdirSync(appDir).some((name) => name.includes(".tmp-")), false);

  // A complete cache is reused: an old mtime survives another run.
  const old = new Date("2020-01-01T00:00:00.000Z");
  await utimes(join(uiDir, "index.html"), old, old);
  execFileSync(binary, ["--version"], { env, encoding: "utf8" });
  assert.ok((await stat(join(uiDir, "index.html"))).mtimeMs < Date.now() - 1000);
  assert.equal(readdirSync(appDir).some((name) => name.includes(".tmp-")), false);
});

test("default executable name adds .exe only on Windows", () => {
  assert.equal(defaultExecutableName("synthetic", "linux"), "synthetic");
  assert.equal(defaultExecutableName("synthetic", "win32"), "synthetic.exe");
});
