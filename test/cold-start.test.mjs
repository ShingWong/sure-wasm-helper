// SPDX-License-Identifier: MIT
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertColdStart } from "../dist/bench-cold.js";
import { runSurePackCli } from "../dist/packager.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

test("packaged synthetic app starts within the cold-start budget", { timeout: 240000 }, async () => {
  const tmp = join(root, "test", ".tmp");
  const cache = join(tmp, "cold-cache");
  const binary = join(tmp, "sure-synthetic");
  await mkdir(tmp, { recursive: true });
  await rm(cache, { recursive: true, force: true });
  await rm(binary, { force: true });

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
    "--no-args-args",
    "serve --ui --ui-dir {uiDir}",
  ]);
  assert.equal(code, 0);

  const version = execFileSync(binary, ["--version"], { encoding: "utf8" });
  assert.match(version, /sure-synthetic 0\.1\.0/);

  const measurement = await assertColdStart({
    binary,
    runs: 5,
    budgetMs: 350,
    timeoutMs: 15000,
    httpPath: "/",
    minBodyBytes: 1024,
    env: { XDG_CACHE_HOME: cache },
  });
  assert.equal(measurement.pass, true);
  assert.ok(measurement.median <= 350, `median ${measurement.median}ms`);
  for (const run of measurement.runs) {
    assert.ok(run.bodyBytes > 1024);
    assert.match(run.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  }
});
