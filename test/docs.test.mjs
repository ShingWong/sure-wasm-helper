// SPDX-License-Identifier: MIT
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

test("docs index links every contract document", () => {
  const output = execFileSync(process.execPath, ["scripts/verify-docs.mjs"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.match(output, /verify-docs: ok/);
});
