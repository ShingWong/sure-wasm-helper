# Error codes

Every error crossing the public API is an `Error` with a stable `.code` string.
Codes are never reused for a different meaning. A CLI prints
`<code>: <message>` on stderr and exits with status 1; success exits 0. Library
callers decide whether to throw or return a result — `updater` returns
`{ ok: false, code, error }` for expected operational failures, while
`mountWasmCore` throws.

## WASM loader (`wasm-loader`)

| Code | When | Effect |
|------|------|--------|
| `E_WASM_ABI_MISMATCH` | `sure_abi_version` (or `abi.version`) is missing, throws, or does not equal `expectedAbi` | Throws before `init`; nothing is executed |
| `E_WASM_INIT_FAILED` | `sure_init` / `abi.init` returned non-zero | Throws; handle is not returned |
| `E_WASM_MEMORY` | A pointer/length is out of bounds, the module has no usable `memory`, or `sure_alloc` returned zero/unusable memory | Throws; no partial decode |
| `E_WASM_EFFECT_INVALID` | Effect JSON is not valid JSON, not an array, or an entry has no string `kind` | Throws; drive stops |
| `E_WASM_DRIVE_LIMIT` | More than `maxSteps` drain rounds without going idle | Throws; guards an infinite reactor |
| `E_WASM_CLOSED` | `drive()` or `feed()` called after `close()`, including a `drive()` that was queued behind an earlier call | Throws; `close()` is idempotent |

`feed()` returns the raw module return code; it does not throw for a non-zero
`feed` result. `close()` is idempotent and does not cancel an effect already
awaited by `drive()`; a queued or later `drive()` rejects with
`E_WASM_CLOSED` once it reaches the front of the queue.

## WASI socket adapter (`wasi-socket`)

| Code | When | Effect |
|------|------|--------|
| `E_WASI_SOCKET_UNAVAILABLE` | Runtime or component file is missing | Rejects `connect`/`listen` before spawning |
| `E_WASI_SOCKET_TIMEOUT` | `connect` exceeded `timeoutMs` | Kills the child and rejects |
| `E_WASI_SOCKET_OVERFLOW` | Combined stdout+stderr in `connect` would exceed `maxBytes` (default 1 MiB) | Kills the child with `SIGKILL`, clears the timeout and rejects; no partial reply is returned |
| `E_WASI_SOCKET_FAILED` | The runtime could not be spawned, or a listening child emitted an async `'error'` | Rejects `connect`/`listen`, or calls `WasiListenOptions.onError` |

`connect()` resolves with `{ connected: false, stderr }` when the runtime exits
non-zero; a non-zero exit is a protocol result, not a helper failure. The
component owns framing and its own output.

For `E_WASI_SOCKET_OVERFLOW`, recovery is caller-side: raise `maxBytes` if the
protocol legitimately returns more output, or treat the peer as hostile and
reconnect. For `E_WASI_SOCKET_FAILED` from `listen()`, the callback receives a
`HelperError`; restart `listen()` once the runtime is available.

## Updater (`updater`)

| Code | When | Effect |
|------|------|--------|
| `E_UPDATE_SOURCE_CHECKOUT` | Running executable is `node`/`node.exe` (source run) | `apply()` returns `{ ok: false, code, error }`; no download |
| `E_UPDATE_INSECURE_URL` | `manifestUrl` or `asset.url` is not `https:` and is not loopback `http:` (`127.0.0.1`, `localhost`, `[::1]`, `::1`) | `check()`/`download()`/`apply()` return `{ ok: false, code, error }` before any fetch |
| `E_UPDATE_MANIFEST` | Manifest fetch, HTTP status, JSON, or shape is invalid | `check()`/`download()` return `{ ok: false, code, error }` |
| `E_UPDATE_DOWNLOAD` | Asset fetch or write failed, the final rename failed, or the body was empty | `${path}.part` is removed; no final file is created |
| `E_UPDATE_CHECKSUM` | Streaming SHA-256 differs from the manifest, or `asset.size` is present and the byte count differs | `${path}.part` is removed; target untouched |
| `E_UPDATE_WAIT_TIMEOUT` | Old pid did not exit within `waitMs` | Swap is not attempted |
| `E_UPDATE_INVALID_PID` | `applyUpdateSwap` received a pid that is not a positive integer | No wait, copy or rename |
| `E_UPDATE_SWAP` | Move/copy/rename/chmod of the running image failed | `.old` is restored; target remains usable |
| `E_UPDATE_APPLY` | The verified helper could not be spawned | `apply()` returns `{ ok: false, code, error }` |

Downloads are written to `${path}.part`, hashed and counted while streaming,
and only renamed to `path` after SHA-256 and the optional declared size match.
Any network, hash or size failure removes `.part`; a failed update never leaves
a partial executable under the final name. When the helper rename reports
`EXDEV` (different filesystems), the swap falls back to copy + chmod + remove of
the source before the same `.old`/rename sequence.

`applyUpdateSwap` returns `{ ok: true, backup }` or throws an error carrying one
of the two swap codes above. `runApplyUpdateCli` catches, prints and exits 1.

## Packager (`packager`, `sure-pack`)

| Code | When | Effect |
|------|------|--------|
| `E_PACKAGE_INPUT` | Missing `--app`/`--entry`/`--ui-dir`/`--out`, or a supplied input file does not exist | CLI exits 1 before building; `--core` is optional |
| `E_PACKAGE_BUILD` | esbuild, `node --experimental-sea-config` or `postject` failed | CLI exits 1; partial output is left out of `dist` |

## Cold-start bench (`bench-cold`)

| Code | When | Effect |
|------|------|--------|
| `E_COLD_START_TIMEOUT` | No HTTP 200 before `timeoutMs` | Kills the child, then throws |
| `E_COLD_START_PARSE` | No bind URL/port could be parsed from output | Kills the child, then throws |
| `E_COLD_START_BUDGET` | Median of `runs` exceeds `budgetMs` | Throws after printing the table |

## Documentation gate (`scripts/verify-docs.mjs`)

The gate is not a library and defines no `E_*` code. It prints the offending
file and exits 1:

- an unlinked `docs/*.md`;
- with `--base <ref>`, a source/package change without the mapped contract
  document (see `docs/design.md`, ADR-006).

## Loopback host

`createLoopbackHost` has no bespoke `E_*` codes. Listen failures reject with
the underlying Node error (for example `EADDRINUSE`); a missing `uiDir` is a
logged warning, not a failure, so the relay and product endpoints can still
start (the static server then returns 404 for files).
