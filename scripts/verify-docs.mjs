// SPDX-License-Identifier: MIT
// Documentation currency gate. Node built-ins only.
//
// Two checks:
//   1. Every docs/*.md except index.md is linked from docs/index.md.
//   2. With --base <git-ref>, a change under src/ or to package.json is
//      accompanied by the mapped contract document (ADR-006).

import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const docsDir = join(root, "docs");
const indexFile = join(docsDir, "index.md");

/** Source/package changes and the documents that must change with them. */
const REQUIRED_DOCS = new Map([
  ["src/wasm-loader.ts", ["docs/abi.md"]],
  ["src/loopback-host.ts", ["docs/design.md"]],
  ["src/wasi-socket.ts", ["docs/design.md", "docs/errors.md"]],
  ["src/updater.ts", ["docs/design.md", "docs/errors.md"]],
  ["src/packager.ts", ["docs/design.md"]],
  ["src/bench-cold.ts", ["docs/design.md", "docs/errors.md"]],
  ["src/installer.ts", ["docs/design.md", "docs/errors.md"]],
  ["src/manifest.ts", ["docs/design.md", "docs/errors.md"]],
  ["bin/sure-pack.mjs", ["docs/design.md"]],
  ["bin/sure-installer.mjs", ["docs/design.md"]],
  ["bin/sure-manifest.mjs", ["docs/design.md"]],
  ["package.json", ["docs/design.md"]],
]);

function parseArgs(argv) {
  const baseAt = argv.indexOf("--base");
  if (baseAt === -1) return { base: null };
  const base = argv[baseAt + 1];
  if (!base) {
    console.error("verify-docs: --base needs a git ref");
    process.exit(1);
  }
  return { base };
}

function checkLinks() {
  const index = readFileSync(indexFile, "utf8");
  const failures = [];
  for (const name of readdirSync(docsDir)) {
    if (!name.endsWith(".md") || name === "index.md") continue;
    const linked =
      index.includes(`](${name})`) ||
      index.includes(`](./${name})`) ||
      index.includes(`](../docs/${name})`);
    if (!linked) failures.push(`docs/${name} is not linked from docs/index.md`);
  }
  return failures;
}

function changedFiles(base) {
  try {
    const out = execFileSync("git", ["diff", "--name-only", base, "--"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (out.trim().length > 0) return out.split("\n").filter(Boolean);
    // A base equal to the current commit has an empty diff; check the index
    // too so a pre-commit run against HEAD still sees staged work.
    const staged = execFileSync("git", ["diff", "--name-only", "--cached"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return staged.split("\n").filter(Boolean);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`verify-docs: cannot diff against '${base}': ${detail}`);
  }
}

function checkCurrency(base) {
  const changed = new Set(changedFiles(base));
  const failures = [];
  for (const file of changed) {
    const required = REQUIRED_DOCS.get(file);
    if (!required && !file.startsWith("src/")) continue;
    const docs = required ?? ["docs/design.md"];
    for (const doc of docs) {
      if (!changed.has(doc)) {
        failures.push(`${file} changed without ${doc}`);
      }
    }
  }
  return failures;
}

let failures = checkLinks();
const { base } = parseArgs(process.argv.slice(2));
if (base) {
  try {
    failures = failures.concat(checkCurrency(base));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

if (failures.length > 0) {
  console.error("verify-docs: documentation is not current");
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("verify-docs: ok");
