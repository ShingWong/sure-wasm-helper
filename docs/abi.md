# WASM ABI v1 and the adapter contract

Status: stable v1. The generic ABI is implemented by `src/wasm-loader.ts`.
Changes to this file are decisions and must be recorded in `session-state`.

## 1. Module shape

- Module name: `sure`
- Integer ABI version: `1`
- Required exports:

| Export | Signature | Meaning |
|--------|-----------|---------|
| `memory` | `WebAssembly.Memory` | Linear memory used by every pointer below |
| `sure_abi_version` | `() -> i32` | Must return `1` |
| `sure_init` | `(configPtr: i32, configLen: i32) -> i32` | Initialise; `0` = ok |
| `sure_effects` | `() -> i32` | Pointer to the current UTF-8 JSON effect array |
| `sure_effects_len` | `() -> i32` | Byte length; `0` = idle |
| `sure_feed` | `(kindPtr, kindLen, dataPtr, dataLen) -> i32` | Deliver a result; `0` = ok |

ABI v1 has **no required imports**. A host may supply optional imports through
the `ports` option; the loader passes them as the `sure` import object:

- `now_ms() -> i64` or `() -> f64` — wall clock in milliseconds.
- `random_bytes(ptr, len)` — fill `len` bytes at `ptr` in the module's memory.

Any other import is the caller's responsibility. The loader always supplies a
`sure` namespace object, even when it is empty.

### Memory rules

The module owns its data. The host writes `sure_init` config and `sure_feed`
payloads into host-owned scratch:

1. **Opt-in allocator.** If the module exports
   `sure_alloc(len: i32) -> i32`, the host calls it for every non-empty write
   and writes only at the returned non-zero pointer. This is the safe choice
   for a module that grows or allocates its own heap. A zero or out-of-bounds
   pointer raises `E_WASM_MEMORY`.
2. **Default scratch.** Without `sure_alloc`, the loader caches one scratch
   region per `WebAssembly.Memory` at the current end of linear memory. It
   reuses the region only while `memory.buffer.byteLength` is unchanged since
   reservation and the payload fits the region's whole-page capacity. If the
   module grew memory in between, the loader reserves a fresh region at the new
   end; it never reuses bytes the module may have claimed. The first write
   grows by whole 64 KiB pages, at least one page.
3. The region is valid only for the duration of that call. A module must copy
   anything it wants to keep.
4. Reads from the module (`sure_effects`) are bounds-checked against the
   current `memory.buffer`; an out-of-range pointer or length raises
   `E_WASM_MEMORY` rather than producing a partial string.

Modules that never expect host writes may ignore `sure_init` config (length 0
is legal). The loader always calls `sure_init(0, 0)` when config is absent.

The honest limit: a module that grows or allocates **without** exporting
`sure_alloc` races the host for the same bytes. Export `sure_alloc` to make
that contract explicit.

## 2. Effects and feeds

`sure_effects()` returns a pointer to a UTF-8 JSON **array**:

```json
[
  { "kind": "echo", "data": { "msg": "hi" }, "id": 1 },
  { "kind": "log", "data": { "level": "info", "msg": "ready" } }
]
```

- `kind` is a non-empty string.
- `data` is any JSON value; `null`, arrays and objects are all legal.
- `id` is an optional string or number used by the module to correlate the
  feed. The loader passes it back untouched in the feedback envelope.

The host drains the array in order, awaits `onEffect(effect)`, and feeds the
result back with `sure_feed(effect.kind, JSON.stringify(result))`. `undefined`
is delivered as `{}`. A non-zero `sure_feed` return is surfaced to the caller
by `feed()`; `drive()` continues unless the module keeps producing effects.

The reactor loop is deterministic and single-threaded:

```
while maxSteps not reached:
  effects = drain()
  if effects is empty: stop
  for effect in effects:
    result = await onEffect(effect)
    feed(effect.kind, result)
throw E_WASM_DRIVE_LIMIT
```

`drive()` may be called again after external `feed()` calls. This is how a
long-lived host injects events (HTTP requests, socket reads, timers) into a
module that has otherwise gone idle. Calls are serialized per handle: a second
`drive()` waits for the first, then checks `closed` and drains, so effects are
never executed concurrently. A rejected drive does not block the next one.
`close()` is idempotent; `feed()` after close throws `E_WASM_CLOSED`, and a
queued or later `drive()` rejects with the same code.

## 3. The JavaScript adapter contract

Not every domain uses the generic `sure_*` names. A domain reactor can be
mounted through a `CoreAbiAdapter`:

```ts
export interface Effect {
  kind: string;
  data: unknown;
  id?: string | number;
}

export interface CoreAbiAdapter<TInstance = WebAssembly.Instance> {
  name: string;
  version(instance: TInstance): number | string;
  init(instance: TInstance, config?: unknown): number;
  drain(instance: TInstance): Effect[];
  feed(
    instance: TInstance,
    feedback: { kind: string; data: unknown; id?: string | number },
  ): number;
  /** Optional: called after each drain+execute round; false stops drive(). */
  until?(instance: TInstance): boolean;
}

mountWasmCore({
  wasmBytes,
  ports,
  onEffect,
  expectedAbi?,   // defaults to 1 when abi is omitted
  abi?,           // defaults to sureAbi
  config?,
  maxSteps?,      // defaults to 1000
  instance?,      // a pre-instantiated domain wrapper
  instantiate?,   // (module, imports) => Promise<TInstance>
});
```

Rules:

- Default `abi` is the exported `sureAbi`; default `expectedAbi` for that
  adapter is `1`.
- When an adapter is supplied, the loader calls `abi.version(instance)` and
  compares it with `expectedAbi` **if** `expectedAbi` was provided. A missing
  version export, a thrown error, or an unequal value raises
  `E_WASM_ABI_MISMATCH`.
- `abi.init` is always called once with the parsed `config` object (`{}` by
  default). A non-zero return raises `E_WASM_INIT_FAILED`.
- `drive()` calls `abi.drain`, awaits `onEffect` for every effect, calls
  `abi.feed`, then evaluates `abi.until?.(instance)`. `false` stops cleanly.
- `maxSteps` counts **rounds**, not individual effects, and still applies.
- `instantiate(module, imports)` lets a domain use generated bindings that
  adapt strings and names (for example AssemblyScript's `instantiate`). The
  adapter then receives that binding object, not a raw `WebAssembly.Instance`.
  `instance` skips instantiation entirely when the caller already has one.
  With neither, the loader calls `WebAssembly.instantiate` itself.
- The returned handle exposes the raw `instance` so a domain can call its own
  exports after the handshake:

```ts
const handle = await mountWasmCore({ wasmBytes, abi: myAbi, onEffect });
const status = (handle.instance.exports.op_status as (id: number) => string)(1);
```

The adapter never receives host I/O. It only translates export names. Domain
logic stays in the module and in the caller's `onEffect`.

## 4. Example adapters

A module that already speaks JSON strings needs only renaming:

```ts
const renamed: CoreAbiAdapter = {
  name: "op-json",
  version: (i) => (i.exports.op_version as () => number)(),
  init: (i, config) =>
    (i.exports.op_init as (json: string) => number)(JSON.stringify(config ?? {})),
  drain: (i) => JSON.parse((i.exports.op_effects as () => string)()),
  feed: (i, f) =>
    (i.exports.op_feed as (kind: string, json: string) => number)(
      f.kind,
      JSON.stringify(f.data ?? {}),
    ),
};
```

A pointer-based C ABI such as the `sm_*` family is the same shape, but
`init`/`feed` write UTF-8 into that module's memory first. The adapter owns
that calling convention; the loader still owns the loop, the `onEffect` await
and the step guard. `test/wasm-loader.test.mjs` contains a working pointer
adapter over a second WAT module.

## 5. Conformance

`test/wasm-loader.test.mjs` exercises the real compiled
`fixtures/synthetic-core.wasm` and a second module through a non-`sure_*`
adapter. The fixture implements the version, init, drain and feed calls; it is
the executable form of this document.
