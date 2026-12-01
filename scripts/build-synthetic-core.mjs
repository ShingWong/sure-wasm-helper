// SPDX-License-Identifier: MIT
// Compile fixtures/synthetic-core.wat with wabt. No system wat2wasm needed.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import wabtFactory from "wabt";

const here = dirname(fileURLToPath(import.meta.url));
const watPath = join(here, "..", "fixtures", "synthetic-core.wat");
const wasmPath = join(here, "..", "fixtures", "synthetic-core.wasm");

const wabt = await wabtFactory();
const module = wabt.parseWat(watPath, readFileSync(watPath, "utf8"), {
  bulk_memory: true,
  mutable_globals: true,
});
module.resolveNames();
module.validate();
const { buffer } = module.toBinary({ write_debug_names: false });

// The hand-written length in the WAT must describe a real JSON array. Catch a
// stale constant here rather than in every consumer's reactor loop.
const { instance } = await WebAssembly.instantiate(buffer, {});
const length = instance.exports.sure_effects_len();
const bytes = new Uint8Array(instance.exports.memory.buffer, instance.exports.sure_effects(), length);
const effects = JSON.parse(new TextDecoder().decode(bytes));
if (!Array.isArray(effects) || effects.length !== 1 || effects[0].kind !== "echo") {
  throw new Error(`synthetic core effect is not a one-item echo array: ${JSON.stringify(effects)}`);
}

writeFileSync(wasmPath, Buffer.from(buffer));
module.destroy();
console.log(`wrote ${wasmPath} (${buffer.length} bytes)`);
