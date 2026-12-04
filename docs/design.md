# Design and decision record

This file records decisions that are not obvious from the code. Each ADR states
context, decision, and the honest cost. Product applications consume this
package, so changes here are API changes.

## ADR-001 — A generic ABI plus an adapter seam

**Context.** The helper was extracted from a product whose core exports a
domain-specific `sm_*` C ABI and keeps a long-lived op reactor. Other products
should not be forced to rename exports, and this package must not know what the
domain is.

**Decision.** Ship a default `sureAbi` implementing the documented `sure_*`
ABI v1, and accept an optional `CoreAbiAdapter` (`version`, `init`, `drain`,
`feed`, optional `until`). The loader owns instantiation, memory-safe string
reads, the await-onEffect loop and the step guard. Adapters translate names
only: no host I/O and no domain logic.

**Cost.** Two code paths (built-in and adapter) must stay in sync on error
semantics. The default path has a memory scratch convention that adapter
authors do not get for free; adapters receive the raw instance and may use
their own calling convention. Tests cover both paths.

### Update 2026-12-01 — reusable scratch and serialized drive

- Host writes (`sure_init` config and `sure_feed` kind+data) go through one
  helper. If the instance exports `sure_alloc(len) -> i32`, the host calls it
  and writes only to the returned non-zero pointer; an unusable result is
  `E_WASM_MEMORY`. This is the safe opt-in for a module that grows or allocates
  its own heap.
- Without `sure_alloc`, a per-`WebAssembly.Memory` `WeakMap` caches a scratch
  region at the end of linear memory. The region is reused only while
  `memory.buffer.byteLength` equals the size recorded at reservation and the
  payload fits its whole-page capacity. If the module grew memory in between,
  the host reserves a fresh region at the new end rather than reusing bytes the
  module may have claimed. The region remains host-owned only for the call; a
  module that keeps a payload must copy it.
- The honest limit is unchanged: a module that grows or allocates **without**
  exporting `sure_alloc` races the host for the same bytes. The safe contract
  is to export `sure_alloc`.
- `drive()` calls are serialized by a promise queue per handle. Each call waits
  for the previous one, then re-checks `closed` and drains. A rejected drive
  swallows its queue slot so the next call still runs; `close()` makes a queued
  or later drive reject with `E_WASM_CLOSED`. `feed()` after close throws the
  same code.

## ADR-002 — One process, two loopback ports

**Context.** A browser UI needs a static origin with cross-origin isolation,
and a browser cannot open raw sockets. The UI therefore needs a same-machine
WebSocket relay. Mixing both on one port makes the relay URL and the UI URL
ambiguous, and a plain browser navigation to the relay should not look like a
protocol error.

**Decision.** `createLoopbackHost` starts two HTTP servers on `127.0.0.1`:
`port` (default 8788) for static files with `index.html` fallback and
`cross-origin-opener-policy: same-origin` /
`cross-origin-embedder-policy: require-corp`; and `relayPort` (default 8787)
for WebSocket upgrades. A plain GET to the relay returns **426 Upgrade
Required** with a body naming the UI URL. Both support ephemeral port `0` and
the host resolves only after both listen. `noOpen` disables the best-effort
browser launch.

**Risk.** Binding anywhere except loopback exposes an unauthenticated static
server and WebSocket relay to the network. The default is `127.0.0.1`; the
caller may override `host` explicitly, and must then own authentication and
firewall policy. The helper does not add auth.

### Update 2026-12-01 — loopback hardening

- Path containment now goes through the exported
  `isPathWithin(root, file, separator = sep)` helper. Both the static handler
  and `resolveUiFile` use it, so Windows `resolve()` results separated by `\`
  are accepted instead of being rejected with 400 / `null`. The traversal guards
  did not move: a raw `..` segment is still rejected before `normalize`, and a
  sibling prefix such as `C:\uix` is not inside `C:\ui`.
- `onWsClose({ context, req, code, reason })` runs exactly once per accepted
  socket, for a normal client close and for `terminate()`. `reason` is decoded
  as UTF-8 and is empty when the peer sent none. Thrown or rejected callback
  errors are logged and never reach the server.
- `relayPort: false` selects single-port mode. No second server is created or
  bound; the same upgrade handler is attached to the UI server, and the handle
  reports `relayPort === uiPort` with `relayUrl = ws://<host>:<uiPort>/`. A
  plain GET on that port still serves the UI with COOP/COEP; the **426 Upgrade
  Required** body exists only on a separately bound relay port. Omitting
  `relayPort` or passing a number keeps the dual-port behaviour and defaults
  (`8788` UI / `8787` relay) unchanged.

### Update 2026-12-04 — standard PWA media types

`.webmanifest` is served as `application/manifest+json; charset=utf-8` and
`.ico` as `image/x-icon`, so a packaged UI can ship a manifest and favicon
without a product-specific content-type override. Unknown extensions still use
`application/octet-stream`.

## ADR-003 — Single-file binaries through Node SEA

**Context.** Node 22 ships a Single Executable Application mechanism. A
product wants one downloadable file per platform without native code.

**Decision.** `sure-pack` (and `packageApp`) bundles the entry with esbuild to
CJS (`platform: node`, `target: node22`), injects a prelude that only runs when
`require("node:sea").isSea()`, embeds UI and core assets, runs
`node --experimental-sea-config`, copies `process.execPath`, injects the blob
with `postject`, and chmods the result. The prelude hashes UI files, the core
and the entry bundle, extracts assets atomically to
`<cache>/<app>/ui-<hash>`, and sets `SURE_APP_UI_DIR`, `SURE_APP_CORE_WASM`
and `SURE_APP_BUILD` (names overridable). With no CLI arguments and
`--no-args-args` configured it rewrites `process.argv` and opens the browser
unless `--no-open` is present. Otherwise it passes through untouched. In every
SEA run it records the caller's original arguments in
`SURE_APP_LAUNCH_ARGS` (overridable, e.g. `--env-launch SURE_MAIL_LAUNCH_ARGS`)
so an update relaunch does not pin the new build to the rewritten `--ui-dir`
of the old one.

**Cost.** SEA is an experimental Node feature; the build pins the running Node
version because the binary is a copy of it. The prelude is a string in the
packager, so it is tested through the real packaged binary (cold-start test),
not by importing it. Sourcemaps are excluded from assets.

### Update 2026-12-01 — atomic cache, optional core, external modules

- Cache extraction writes every asset to `<uiDir>.tmp-<pid>` first and only
  then `renameSync(tmp, uiDir)`. A valid `uiDir` is never removed on the happy
  path. If the rename fails because another process completed the cache first,
  the temp dir is removed and the existing dir is accepted only when it has
  `index.html` (and `core.wasm` when a core is embedded). A stale partial dir
  is removed and the fully written temp dir is renamed into place; a failure
  rethrows after cleaning the temp dir. Partial caches are never left as the
  live cache, and a normal second run reuses the complete cache untouched.
- `core` is optional (`PackageOptions.core?`, `PackagePlan.core: string | null`).
  With no core the packager embeds no `core/core.wasm`, excludes it from
  `assetNames` and the stamp, does not extract it, and does not set the core
  environment variable. `envCore` remains the option name when a core is
  present.
- `external?: string[]` is copied to `PackagePlan.external` and passed straight
  to `esbuild.build({ external })`, so a module that must stay a runtime
  `require()` is not inlined. The CLI accepts repeated `--external <module>`
  flags and the JSON config accepts an array.

## ADR-004 — Self-update by rename, never by overwriting a running image

**Context.** A process cannot reliably overwrite its own executable on Windows,
and replacing a file while it is executing is unsafe everywhere.

**Decision.** `apply()` downloads and verifies the new payload, then spawns it
detached as `apply-update <pid> <target> --relaunch <args...>`. The helper
waits for the old pid to exit, copies itself (the downloaded verified helper)
to `<target>.new`, renames the target to `<target>.old`, renames `.new` into
place, and chmods it. Any failure restores `.old`. `apply()` refuses with
`E_UPDATE_SOURCE_CHECKOUT` when the running executable is `node`/`node.exe`;
replacing Node itself is never the intent. Manifests are compared by `build`
when present, else `version`; when both the running build and the asset carry a
`builtAt` timestamp, a newer local build is not downgraded. Downloads are hashed
while streaming and verified against SHA-256.

**Cost.** After an update, `<target>.old` remains on disk until the next update
or manual cleanup; that is deliberate rollback material. The wait is bounded
(`waitMs`, default 60 s) so a stuck old process produces a clear error rather
than an orphan. Relaunch arguments should be the user's original arguments, not
a launcher's rewritten argv; products record those separately.

### Update 2026-12-01 — atomic download, HTTPS, cross-device swap

- `download()` streams to `${path}.part`, hashing and counting bytes as it
  writes. Only after SHA-256 and the optional `asset.size` match does it remove
  an existing target on Windows and `rename` `.part` into place (chmod on
  non-Windows). Any network, hash or size failure removes `.part` and returns
  `{ ok: false, code, error }`; no partial executable appears under the final
  name. A size mismatch is reported as `E_UPDATE_CHECKSUM`, like a digest
  mismatch.
- `manifestUrl` and `asset.url` must be `https:`. Plain `http:` is accepted
  only for loopback hosts `127.0.0.1`, `localhost`, `[::1]` and `::1` so local
  release tests still work. Anything else fails with
  `E_UPDATE_INSECURE_URL` in `check()` (manifest) or `download()` (asset)
  before a fetch; `apply()` inherits the download check. A URL that cannot be
  parsed is treated the same way: the helper cannot prove it is secure.
- `ApplyUpdateSwapOptions.renameImpl` (default `fs/promises.rename`) moves the
  verified helper to `<target>.new`. An `EXDEV` result falls back to
  `copyFile` + chmod `0o755` on non-Windows + removal of the source, so a
  download on another filesystem still swaps. The target -> `.old` and
  `.new` -> target renames stay native, and the existing rollback of `.old`
  and cleanup of `.new` is unchanged.

## ADR-005 — WASI sockets by shelling out

**Context.** Node's WASI implementation has no socket API. A WASI 0.2
`wasi-socket-server` component needs a runtime that does.

**Decision.** `WasiSocketPort` spawns `wasmtime run -S cli=y -S tcp=y
-S allow-ip-name-lookup=y -S inherit-network=y` (plus `-S tls=y` when asked)
with the component and `connect`/`listen` arguments. It is portable because
there is no native addon; `spawnImpl` is injectable for tests. `available()`
checks the runtime and component file. Missing prerequisites reject with
`E_WASI_SOCKET_UNAVAILABLE`.

**Honest limits.** TLS support depends on the installed wasmtime version and
the component build; this package passes the flag but does not verify the
handshake. The adapter is a process-per-connection convenience, not a
multiplexed server. The `listen` path streams stdout lines; binary framing is
the component's responsibility, not this adapter's.

**Update 2026-12-01 — hardening.** `connect()` now caps combined stdout+stderr
at `maxBytes` (default 1 MiB); over the cap it kills the child with `SIGKILL`
and rejects with `E_WASI_SOCKET_OVERFLOW` exactly once. Prerequisite checks
collapsed into one `resolvePrerequisites()` pass, and
`WasiSocketPortOptions.resolveImpl` injects runtime discovery so tests can run
a mock `spawnImpl` without wasmtime. `listen()` accepts
`WasiListenOptions.onError`, always attaches a child `'error'` listener (an
async error is never an unhandled EventEmitter error), and flushes a non-empty
trailing stdout line — with a trailing `\r` stripped — on `'close'`.

## ADR-006 — Documentation and errors are gated

**Context.** Extracted helpers drift: the code changes, the ABI table does not,
and consumers discover the mismatch at runtime.

**Decision.** `scripts/verify-docs.mjs` (Node built-ins only) fails when a
`docs/*.md` other than `index.md` is not linked from `index.md`. With
`--base <ref>` it fails when `src/` or `package.json` changed without a
matching change to the mapped contract document:

| Change | Required document |
|--------|-------------------|
| `src/wasm-loader.ts` | `docs/abi.md` |
| `src/loopback-host.ts` | `docs/design.md` |
| `src/wasi-socket.ts` | `docs/design.md`, `docs/errors.md` |
| `src/updater.ts` | `docs/design.md`, `docs/errors.md` |
| `src/packager.ts`, `bin/sure-pack.mjs` | `docs/design.md` |
| `src/bench-cold.ts` | `docs/design.md`, `docs/errors.md` |
| `src/installer.ts` | `docs/design.md`, `docs/errors.md` |
| `src/manifest.ts` | `docs/design.md`, `docs/errors.md` |
| `bin/sure-installer.mjs`, `bin/sure-manifest.mjs` | `docs/design.md` |
| `package.json` | `docs/design.md` |
| any other `src/**` | `docs/design.md` |

Every public error carries `E_*` and is listed in `docs/errors.md`. CLIs exit
non-zero and print the code and message; library callers may inspect `.code`.

**Cost.** A pure refactor under `src/` requires touching `docs/design.md`,
even when behaviour is unchanged. That is accepted: the document records the
current design, not only deltas.

## ADR-007 — Generic installers and release manifests

**Context.** Each application that ships a SEA binary also needs a bootstrap
installer (`curl | sh`, `irm | iex`) and a `latest.json` manifest. Copying both
into every product duplicates security-sensitive shell and PowerShell, and the
copies drift.

**Decision.** `./manifest` builds and merges release fragments; `./installer`
renders two installers from product-neutral options. The installer generator
validates every field before interpolation (`app`, `repo`, `binaryName`, URL
and path allow-lists), so a product value cannot become shell or PowerShell
code. The generated scripts:

- verify SHA-256 and, when present, the manifest's byte size; a missing hash
  tool is a hard failure, never a skipped check;
- stage the replacement inside the destination directory and rename it, so the
  install is atomic and cannot fail with `EXDEV`; a failed verification leaves
  the previous binary in place;
- default to HTTPS with TLS 1.2+ and constrain redirects with
  `--proto-redir '=https'`. Both HTTPS-only flags are omitted **only** when the
  caller passes an explicit loopback `--manifest-url` / `-ManifestUrl`;
- never edit shell dotfiles, never delete user data, and only remove the
  installed binary on `--uninstall`;
- on Windows, use `Invoke-WebRequest -UseBasicParsing` on PowerShell 5.1,
  `$ProgressPreference = 'SilentlyContinue'`, a `.exe` → `.old` rename swap
  with rollback, and `[Environment]::SetEnvironmentVariable` for `PATH`;
  `-Uninstall` removes only `<bin>.exe`/`.old`, never the install directory or
  its parent (a `Programs\sure-mail` directory may hold a click-to-install
  bootstrap or sibling apps).

`buildReleaseManifestFragment` preserves `released` and per-asset `builtAt`;
`mergeReleaseManifests` keeps the newest `released` and rejects duplicate
platform keys. The updater's downgrade protection therefore keeps working.

**Cost.** The templates are string-built and need tests on POSIX `sh`,
PowerShell 5.1 and 7+, and the `awk` manifest parser. The installer test suite
covers pretty and minified JSON, reordered keys, a stripped `PATH`, hash/size
failures, loopback-only URLs, spaces in the install directory and uninstall.
