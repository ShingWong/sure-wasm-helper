// SPDX-License-Identifier: MIT
// Generic WebAssembly reactor host: instantiate a module, drain effects, feed
// results back, repeat. The default ABI is the documented `sure_*` v1 ABI; a
// domain may supply a CoreAbiAdapter instead.

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export interface Effect {
  kind: string;
  data: unknown;
  id?: string | number;
}

export interface AdapterFeedback {
  kind: string;
  data: unknown;
  id?: string | number;
}

/**
 * Translates a domain module's exports into the reactor contract.
 *
 * An adapter performs no I/O and contains no domain logic: it only calls the
 * module and returns plain JSON values. `drain` must return an empty array when
 * the module is idle, and `feed` receives the result of `onEffect`.
 */
export interface CoreAbiAdapter<TInstance = WebAssembly.Instance> {
  name: string;
  version(instance: TInstance): number | string;
  init(instance: TInstance, config?: unknown): number;
  drain(instance: TInstance): Effect[];
  feed(instance: TInstance, feedback: AdapterFeedback): number;
  /** Called after each drain+execute round; return false to stop drive(). */
  until?(instance: TInstance): boolean;
}

export interface MountWasmCoreOptions<TInstance = WebAssembly.Instance> {
  /** Bytes or a compiled module. Omit only when `instance` is supplied. */
  wasmBytes?: BufferSource | WebAssembly.Module;
  /** A pre-instantiated domain wrapper (for example an asc binding object). */
  instance?: TInstance;
  /**
   * Custom instantiation hook. Receives the compiled module and the `sure`
   * import object; use this for bindings that adapt names and strings (asc).
   */
  instantiate?: (module: WebAssembly.Module, imports: WebAssembly.Imports) => Promise<TInstance>;
  /** Optional host imports, passed to the module as the `sure` namespace. */
  ports?: Record<string, unknown>;
  onEffect: (effect: Effect) => unknown | Promise<unknown>;
  /** Expected ABI version. Defaults to 1 for sureAbi; unset for custom adapters. */
  expectedAbi?: number | string;
  /** Domain adapter. Defaults to `sureAbi`. */
  abi?: CoreAbiAdapter<TInstance>;
  /** JSON-serialisable config passed to init. Defaults to `{}`. */
  config?: unknown;
  /** Maximum drain rounds per drive(). Defaults to 1000. */
  maxSteps?: number;
  onLog?: (level: string, message: string) => void;
}

export interface CoreHandle<TInstance = WebAssembly.Instance> {
  abiVersion: number | string;
  /** Run the reactor until idle, `until` returns false, or the guard trips. */
  drive(): Promise<number>;
  /** Deliver an external result. Returns the module's raw return code. */
  feed(kind: string, data: unknown, id?: string | number): number;
  close(): void;
  /** The raw instance, for a domain's own exports after the handshake. */
  instance: TInstance;
}

/** A public helper error with a stable `.code`. */
export class HelperError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options as ErrorOptions);
    this.name = "HelperError";
    this.code = code;
  }
}

function fail(code: string, message: string, cause?: unknown): never {
  throw new HelperError(code, message, { cause });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function memoryOf(instance: WebAssembly.Instance): WebAssembly.Memory {
  const memory = instance.exports["memory"];
  if (!(memory instanceof WebAssembly.Memory)) {
    fail("E_WASM_MEMORY", "module does not export a WebAssembly.Memory named 'memory'");
  }
  return memory;
}

function readMemory(memory: WebAssembly.Memory, ptr: number, len: number): Uint8Array {
  if (!Number.isInteger(ptr) || !Number.isInteger(len) || ptr < 0 || len < 0) {
    fail("E_WASM_MEMORY", `invalid memory range (ptr=${String(ptr)}, len=${String(len)})`);
  }
  if (ptr + len > memory.buffer.byteLength) {
    fail(
      "E_WASM_MEMORY",
      `memory range out of bounds (ptr=${ptr}, len=${len}, size=${memory.buffer.byteLength})`,
    );
  }
  return new Uint8Array(memory.buffer, ptr, len);
}

interface ScratchRegion {
  ptr: number;
  /** Bytes reserved at `ptr`; whole 64 KiB pages. */
  cap: number;
  /** `memory.buffer.byteLength` when the region was reserved. */
  memorySize: number;
}

/**
 * Host-owned scratch at the end of linear memory, keyed by the memory itself.
 *
 * Reusing the region avoids growing one page per write. It is only reused while
 * linear memory has not changed size: if the module grew (or will grow) its own
 * heap, the host reserves a fresh region at the new end instead of writing over
 * bytes the module may have claimed.
 */
const scratchRegions = new WeakMap<WebAssembly.Memory, ScratchRegion>();

/**
 * Write a host payload into the module's linear memory.
 *
 * Safety contract:
 * - A module that can grow or allocate its heap must export
 *   `sure_alloc(len: i32) -> i32` and return a non-zero pointer for a non-empty
 *   request. The host then writes only to that allocation.
 * - Without `sure_alloc`, the host uses a cached scratch region at the end of
 *   linear memory. The region is host-owned only until the module grows memory;
 *   a module that calls `memory.grow` between writes gets a fresh region at the
 *   new end. A module that grows or allocates without exporting `sure_alloc`
 *   races the host for the same bytes, so exporting `sure_alloc` is the safe
 *   opt-in.
 * - The region is valid only for the duration of the call. A module must copy
 *   anything it wants to keep.
 */
function writeHostBytes(
  instance: WebAssembly.Instance,
  memory: WebAssembly.Memory,
  bytes: Uint8Array,
): { ptr: number; len: number } {
  if (bytes.length === 0) return { ptr: 0, len: 0 };

  const alloc = instance.exports["sure_alloc"];
  if (typeof alloc === "function") {
    let ptr: unknown;
    try {
      ptr = (alloc as (len: number) => number)(bytes.length);
    } catch (error) {
      fail("E_WASM_MEMORY", `sure_alloc(${bytes.length}) threw`, error);
    }
    if (
      typeof ptr !== "number" ||
      !Number.isInteger(ptr) ||
      ptr <= 0 ||
      ptr + bytes.length > memory.buffer.byteLength
    ) {
      fail(
        "E_WASM_MEMORY",
        `sure_alloc(${bytes.length}) returned an unusable pointer (${String(ptr)})`,
      );
    }
    new Uint8Array(memory.buffer, ptr, bytes.length).set(bytes);
    return { ptr, len: bytes.length };
  }

  const memorySize = memory.buffer.byteLength;
  let region = scratchRegions.get(memory);
  if (!region || region.memorySize !== memorySize || bytes.length > region.cap) {
    const ptr = memorySize;
    const pages = Math.max(1, Math.ceil(bytes.length / 65536));
    let result: number;
    try {
      result = memory.grow(pages);
    } catch (error) {
      fail("E_WASM_MEMORY", `could not grow wasm memory by ${pages} page(s)`, error);
    }
    if (result < 0) fail("E_WASM_MEMORY", `could not grow wasm memory by ${pages} page(s)`);
    region = { ptr, cap: pages * 65536, memorySize: memory.buffer.byteLength };
    scratchRegions.set(memory, region);
  }
  new Uint8Array(memory.buffer, region.ptr, bytes.length).set(bytes);
  return { ptr: region.ptr, len: bytes.length };
}

function decodeUtf8(bytes: Uint8Array): string {
  try {
    return decoder.decode(bytes);
  } catch (error) {
    fail("E_WASM_EFFECT_INVALID", "module returned invalid UTF-8", error);
  }
}

function validateEffects(parsed: unknown): Effect[] {
  if (!Array.isArray(parsed)) {
    fail("E_WASM_EFFECT_INVALID", `effect payload must be a JSON array, got ${typeof parsed}`);
  }
  return parsed.map((entry, index) => {
    if (!isRecord(entry)) {
      fail("E_WASM_EFFECT_INVALID", `effect ${index} is not an object`);
    }
    const kind = entry["kind"];
    if (typeof kind !== "string" || kind.length === 0) {
      fail("E_WASM_EFFECT_INVALID", `effect ${index} needs a non-empty string 'kind'`);
    }
    const id = entry["id"];
    if (id !== undefined && typeof id !== "string" && typeof id !== "number") {
      fail("E_WASM_EFFECT_INVALID", `effect ${index} 'id' must be a string or number`);
    }
    const effect: Effect = {
      kind,
      data: Object.prototype.hasOwnProperty.call(entry, "data") ? entry["data"] : null,
    };
    if (id !== undefined) effect.id = id;
    return effect;
  });
}

function exportFunction(
  instance: WebAssembly.Instance,
  name: string,
): (...args: number[]) => number {
  const fn = instance.exports[name];
  if (typeof fn !== "function") {
    fail("E_WASM_ABI_MISMATCH", `module does not export '${name}'`);
  }
  return fn as (...args: number[]) => number;
}

function checkFeedCode(code: unknown, name: string): number {
  if (typeof code !== "number" || !Number.isInteger(code)) {
    fail("E_WASM_EFFECT_INVALID", `${name} returned a non-integer code`);
  }
  return code;
}

/** The built-in `sure_*` ABI v1 adapter. */
export const sureAbi: CoreAbiAdapter<WebAssembly.Instance> = {
  name: "sure-v1",

  version(instance) {
    return exportFunction(instance, "sure_abi_version")();
  },

  init(instance, config) {
    const memory = memoryOf(instance);
    const bytes = encoder.encode(JSON.stringify(config ?? {}));
    const scratch = writeHostBytes(instance, memory, bytes);
    return checkFeedCode(exportFunction(instance, "sure_init")(scratch.ptr, scratch.len), "sure_init");
  },

  drain(instance) {
    const lenFn = exportFunction(instance, "sure_effects_len");
    const ptrFn = exportFunction(instance, "sure_effects");
    const len = checkFeedCode(lenFn(), "sure_effects_len");
    if (len === 0) return [];
    if (len < 0) fail("E_WASM_EFFECT_INVALID", `sure_effects_len returned ${len}`);
    const ptr = checkFeedCode(ptrFn(), "sure_effects");
    const memory = memoryOf(instance);
    let parsed: unknown;
    try {
      parsed = JSON.parse(decodeUtf8(readMemory(memory, ptr, len)));
    } catch (error) {
      if (error instanceof HelperError) throw error;
      fail("E_WASM_EFFECT_INVALID", `could not parse effect JSON: ${String(error)}`, error);
    }
    return validateEffects(parsed);
  },

  feed(instance, feedback) {
    const memory = memoryOf(instance);
    const kind = encoder.encode(feedback.kind);
    const data = encoder.encode(JSON.stringify(feedback.data === undefined ? {} : feedback.data));
    // Keep both strings in one scratch allocation so a module can read them
    // from a single contiguous region.
    const combined = new Uint8Array(kind.length + data.length);
    combined.set(kind, 0);
    combined.set(data, kind.length);
    const scratch = writeHostBytes(instance, memory, combined);
    return checkFeedCode(
      exportFunction(instance, "sure_feed")(
        scratch.ptr,
        kind.length,
        scratch.ptr + kind.length,
        data.length,
      ),
      "sure_feed",
    );
  },
};

async function compile(wasmBytes: BufferSource | WebAssembly.Module): Promise<WebAssembly.Module> {
  if (wasmBytes instanceof WebAssembly.Module) return wasmBytes;
  try {
    return await WebAssembly.compile(wasmBytes);
  } catch (error) {
    fail("E_WASM_ABI_MISMATCH", `could not compile wasm module: ${String(error)}`, error);
  }
}

/**
 * Instantiate a reactor and hand back a drive/feed handle.
 *
 * With no `abi`, the module must implement `sure_*` ABI v1 and `expectedAbi`
 * defaults to 1. With an adapter, the version is checked only when
 * `expectedAbi` is supplied.
 */
export async function mountWasmCore<TInstance = WebAssembly.Instance>(
  options: MountWasmCoreOptions<TInstance>,
): Promise<CoreHandle<TInstance>> {
  const abi = (options.abi ?? sureAbi) as unknown as CoreAbiAdapter<TInstance>;
  const expectedAbi =
    options.expectedAbi !== undefined ? options.expectedAbi : options.abi === undefined ? 1 : undefined;
  const maxSteps = options.maxSteps ?? 1000;
  if (!Number.isInteger(maxSteps) || maxSteps < 1) {
    throw new TypeError("maxSteps must be a positive integer");
  }
  if (typeof options.onEffect !== "function") {
    throw new TypeError("onEffect must be a function");
  }

  const log = options.onLog ?? ((): void => {});
  const imports = { sure: options.ports ?? {} } as unknown as WebAssembly.Imports;
  let instance: TInstance;
  if (options.instance !== undefined) {
    instance = options.instance;
  } else if (options.wasmBytes === undefined) {
    throw new TypeError("mountWasmCore needs wasmBytes or instance");
  } else {
    const module = await compile(options.wasmBytes);
    try {
      instance =
        options.instantiate !== undefined
          ? await options.instantiate(module, imports)
          : (await WebAssembly.instantiate(module, imports)) as TInstance;
    } catch (error) {
      fail("E_WASM_ABI_MISMATCH", `could not instantiate wasm module: ${String(error)}`, error);
    }
  }

  let abiVersion: number | string;
  try {
    abiVersion = abi.version(instance);
  } catch (error) {
    if (error instanceof HelperError && error.code === "E_WASM_ABI_MISMATCH") throw error;
    fail("E_WASM_ABI_MISMATCH", `adapter '${abi.name}' could not read the ABI version`, error);
  }
  if (expectedAbi !== undefined && String(abiVersion) !== String(expectedAbi)) {
    fail(
      "E_WASM_ABI_MISMATCH",
      `expected ABI ${String(expectedAbi)}, module reports ${String(abiVersion)}`,
    );
  }

  const config = options.config ?? {};
  let initCode: number;
  try {
    initCode = abi.init(instance, config);
  } catch (error) {
    if (error instanceof HelperError && error.code === "E_WASM_MEMORY") throw error;
    fail("E_WASM_INIT_FAILED", `adapter '${abi.name}' init threw: ${String(error)}`, error);
  }
  if (initCode !== 0) {
    fail("E_WASM_INIT_FAILED", `init returned ${initCode}`);
  }

  let closed = false;
  // Serializes drive() calls: each waits for the previous one, then checks
  // `closed` and runs. The queue swallows rejections so one failed drive does
  // not poison later calls.
  let queue: Promise<unknown> = Promise.resolve();

  const feed = (kind: string, data: unknown, id?: string | number): number => {
    if (closed) fail("E_WASM_CLOSED", "wasm core is closed");
    if (typeof kind !== "string" || kind.length === 0) {
      throw new TypeError("feed kind must be a non-empty string");
    }
    const feedback: AdapterFeedback = { kind, data: data === undefined ? {} : data };
    if (id !== undefined) feedback.id = id;
    return abi.feed(instance, feedback);
  };

  const drain = async (): Promise<number> => {
    if (closed) fail("E_WASM_CLOSED", "wasm core is closed");
    let processed = 0;
    for (let step = 0; step < maxSteps; step += 1) {
      const effects = abi.drain(instance);
      if (!Array.isArray(effects)) {
        fail("E_WASM_EFFECT_INVALID", `adapter '${abi.name}' drain did not return an array`);
      }
      if (effects.length === 0) return processed;
      for (const effect of effects) {
        const normalized = validateEffects([effect])[0];
        const result = await options.onEffect(normalized);
        feed(normalized.kind, result === undefined ? {} : result, normalized.id);
        processed += 1;
      }
      if (abi.until?.(instance) === false) return processed;
    }
    fail("E_WASM_DRIVE_LIMIT", `drive exceeded ${maxSteps} steps`);
  };

  const drive = (): Promise<number> => {
    const run = queue.then(drain);
    queue = run.catch(() => undefined);
    return run;
  };

  log("debug", `wasm: mounted '${abi.name}' ABI ${String(abiVersion)}`);

  return {
    abiVersion,
    drive,
    feed,
    close(): void {
      closed = true;
    },
    instance,
  };
}
