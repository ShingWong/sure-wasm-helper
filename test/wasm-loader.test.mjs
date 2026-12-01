// SPDX-License-Identifier: MIT
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import wabtFactory from "wabt";
import { mountWasmCore } from "../dist/wasm-loader.js";

const here = dirname(fileURLToPath(import.meta.url));
const synthetic = readFileSync(join(here, "..", "fixtures", "synthetic-core.wasm"));
const EFFECT = '[{"kind":"echo","data":{"msg":"hi"},"id":1}]';
const EFFECT_LEN = 44;

let wabtPromise;
function wabt() {
  wabtPromise ??= wabtFactory();
  return wabtPromise;
}

async function watBytes(source) {
  const module = (await wabt()).parseWat("test.wat", source, {
    bulk_memory: true,
    mutable_globals: true,
  });
  module.resolveNames();
  module.validate();
  const { buffer } = module.toBinary({ write_debug_names: false });
  module.destroy();
  return new Uint8Array(buffer);
}

function text(memory, ptr, len) {
  return new TextDecoder().decode(new Uint8Array(memory.buffer, ptr, len));
}

test("sure ABI: init, one echo effect, feed synthetic:true, then idle", async () => {
  const effects = [];
  const handle = await mountWasmCore({
    wasmBytes: synthetic,
    onEffect: (effect) => {
      effects.push(effect);
      return { synthetic: true, kind: effect.kind, received: effect.data };
    },
  });

  assert.equal(handle.abiVersion, 1);
  assert.equal(await handle.drive(), 1);
  assert.deepEqual(effects, [{ kind: "echo", data: { msg: "hi" }, id: 1 }]);

  const exports = handle.instance.exports;
  const fed = JSON.parse(
    text(exports.memory, exports.sure_last_feed_ptr(), exports.sure_last_feed_len()),
  );
  assert.deepEqual(fed, { synthetic: true, kind: "echo", received: { msg: "hi" } });
  assert.equal(exports.sure_synthetic(), 1);

  assert.equal(await handle.drive(), 0, "drive is reusable and idle after the feed");
  handle.close();
});

test("undefined effect results are delivered as {}", async () => {
  let mounted;
  mounted = await mountWasmCore({
    wasmBytes: synthetic,
    onEffect: () => undefined,
  });
  await mounted.drive();
  const exports = mounted.instance.exports;
  const fed = text(exports.memory, exports.sure_last_feed_ptr(), exports.sure_last_feed_len());
  assert.equal(fed, "{}");
  mounted.close();
});

test("ABI mismatch throws E_WASM_ABI_MISMATCH", async () => {
  const wrongVersion = await watBytes(
    `(module (func (export "sure_abi_version") (result i32) i32.const 2))`,
  );
  await assert.rejects(
    mountWasmCore({ wasmBytes: wrongVersion, onEffect: () => ({}) }),
    (error) => error.code === "E_WASM_ABI_MISMATCH",
  );

  const missing = await watBytes(`(module (memory (export "memory") 1))`);
  await assert.rejects(
    mountWasmCore({ wasmBytes: missing, onEffect: () => ({}) }),
    (error) => error.code === "E_WASM_ABI_MISMATCH",
  );
});

test("a custom adapter runs a non-sure_* ABI and receives config", async () => {
  const module = await watBytes(`
    (module
      (memory (export "memory") 2)
      (data (i32.const 0) "${EFFECT.replaceAll('"', '\\"')}")
      (global $queued (mut i32) (i32.const 1))
      (func (export "op_version") (result i32) i32.const 7)
      (func (export "op_init") (result i32)
        (global.set $queued (i32.const 1))
        i32.const 0)
      (func (export "op_effects") (result i32) i32.const 0)
      (func (export "op_effects_len") (result i32)
        (if (result i32) (global.get $queued)
          (then (i32.const ${EFFECT_LEN}))
          (else (i32.const 0))))
      (func (export "op_feed") (param i32 i32 i32 i32) (result i32)
        (global.set $queued (i32.const 0))
        i32.const 0))
  `);

  let configSeen;
  let fedData;
  const opAbi = {
    name: "op-test",
    version: (instance) => instance.exports.op_version(),
    init: (instance, config) => {
      configSeen = config;
      return instance.exports.op_init();
    },
    drain: (instance) => {
      const len = instance.exports.op_effects_len();
      if (len === 0) return [];
      const ptr = instance.exports.op_effects();
      return JSON.parse(text(instance.exports.memory, ptr, len));
    },
    feed: (instance, feedback) => {
      fedData = feedback.data;
      const memory = instance.exports.memory;
      const base = 8192;
      const kind = new TextEncoder().encode(feedback.kind);
      const data = new TextEncoder().encode(JSON.stringify(feedback.data));
      new Uint8Array(memory.buffer, base, kind.length + data.length).set(kind, 0);
      new Uint8Array(memory.buffer, base + kind.length, data.length).set(data);
      return instance.exports.op_feed(base, kind.length, base + kind.length, data.length);
    },
  };

  const handle = await mountWasmCore({
    wasmBytes: module,
    abi: opAbi,
    expectedAbi: 7,
    config: { ticket: 42 },
    onEffect: (effect) => ({ ok: true, saw: effect.data }),
  });
  assert.equal(handle.abiVersion, 7);
  assert.deepEqual(configSeen, { ticket: 42 });
  assert.equal(await handle.drive(), 1);
  assert.deepEqual(fedData, { ok: true, saw: { msg: "hi" } });
  handle.close();
});

test("custom adapter version mismatch throws E_WASM_ABI_MISMATCH", async () => {
  const module = await watBytes(`
    (module
      (memory (export "memory") 1)
      (func (export "op_version") (result i32) i32.const 7)
      (func (export "op_init") (result i32) i32.const 0)
      (func (export "op_effects_len") (result i32) i32.const 0))
  `);
  const opAbi = {
    name: "op-test",
    version: (instance) => instance.exports.op_version(),
    init: (instance) => instance.exports.op_init(),
    drain: () => [],
    feed: () => 0,
  };
  await assert.rejects(
    mountWasmCore({ wasmBytes: module, abi: opAbi, expectedAbi: 8, onEffect: () => ({}) }),
    (error) => error.code === "E_WASM_ABI_MISMATCH",
  );
});

test("drive guard trips E_WASM_DRIVE_LIMIT on a core that never idles", async () => {
  const infinite = await watBytes(`
    (module
      (memory (export "memory") 1)
      (data (i32.const 0) "${EFFECT.replaceAll('"', '\\"')}")
      (func (export "sure_abi_version") (result i32) i32.const 1)
      (func (export "sure_init") (param i32 i32) (result i32) i32.const 0)
      (func (export "sure_effects") (result i32) i32.const 0)
      (func (export "sure_effects_len") (result i32) i32.const ${EFFECT_LEN})
      (func (export "sure_feed") (param i32 i32 i32 i32) (result i32) i32.const 0))
  `);
  await assert.rejects(
    mountWasmCore({ wasmBytes: infinite, onEffect: () => ({}), maxSteps: 3 }).then((core) =>
      core.drive(),
    ),
    (error) => error.code === "E_WASM_DRIVE_LIMIT",
  );
});

test("adapter until() false stops drive before the step guard", async () => {
  const infinite = await watBytes(`
    (module
      (memory (export "memory") 1)
      (data (i32.const 0) "${EFFECT.replaceAll('"', '\\"')}")
      (func (export "op_version") (result i32) i32.const 1)
      (func (export "op_init") (result i32) i32.const 0)
      (func (export "op_effects") (result i32) i32.const 0)
      (func (export "op_effects_len") (result i32) i32.const ${EFFECT_LEN})
      (func (export "op_feed") (param i32 i32 i32 i32) (result i32) i32.const 0))
  `);
  const opAbi = {
    name: "until-test",
    version: (instance) => instance.exports.op_version(),
    init: (instance) => instance.exports.op_init(),
    drain: (instance) => {
      const len = instance.exports.op_effects_len();
      return JSON.parse(text(instance.exports.memory, instance.exports.op_effects(), len));
    },
    feed: () => 0,
    until: () => false,
  };
  const handle = await mountWasmCore({ wasmBytes: infinite, abi: opAbi, maxSteps: 2, onEffect: () => ({}) });
  assert.equal(await handle.drive(), 1);
  handle.close();
});

test("custom instantiate can supply a domain wrapper (asc-style)", async () => {
  let drained = false;
  const facade = {
    exports: {
      version: () => "0.8.0",
      init: () => 0,
      effects: () => {
        if (drained) return "[]";
        drained = true;
        return '[{"kind":"echo","data":{"msg":"via-facade"}}]';
      },
      feed: () => 0,
    },
  };
  let fed;
  const facadeAbi = {
    name: "facade-test",
    version: (instance) => instance.exports.version(),
    init: (instance) => instance.exports.init(),
    drain: (instance) => JSON.parse(instance.exports.effects()),
    feed: (instance, feedback) => {
      fed = feedback;
      return instance.exports.feed();
    },
  };

  const handle = await mountWasmCore({
    wasmBytes: synthetic,
    instantiate: async () => facade,
    abi: facadeAbi,
    expectedAbi: "0.8.0",
    onEffect: (effect) => ({ ok: true, saw: effect.data }),
  });
  assert.equal(handle.instance, facade);
  assert.equal(handle.abiVersion, "0.8.0");
  assert.equal(await handle.drive(), 1);
  assert.deepEqual(fed, { kind: "echo", data: { ok: true, saw: { msg: "via-facade" } } });
  handle.close();
});

test("feed after close throws E_WASM_CLOSED", async () => {
  const handle = await mountWasmCore({ wasmBytes: synthetic, onEffect: () => ({}) });
  handle.close();
  assert.throws(
    () => handle.feed("echo", {}),
    (error) => error.code === "E_WASM_CLOSED",
  );
});
