// SPDX-License-Identifier: MIT
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeStamp,
  defaultExecutableName,
  parsePackageCli,
  resolvePackagePlan,
  splitArgs,
} from "../dist/packager.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const entry = join(root, "fixtures", "synthetic-app", "entry.ts");
const uiDir = join(root, "fixtures", "synthetic-app", "ui");
const core = join(root, "fixtures", "synthetic-core.wasm");
const out = join(root, "test", ".tmp", "plan-only");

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

test("default executable name adds .exe only on Windows", () => {
  assert.equal(defaultExecutableName("synthetic", "linux"), "synthetic");
  assert.equal(defaultExecutableName("synthetic", "win32"), "synthetic.exe");
});
