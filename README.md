# sure-wasm-helper

Generic, MIT-licensed runtime plumbing for applications that put their logic in
a WebAssembly reactor and their UI in a browser. The package contains **no
domain logic** — no protocols, accounts, message formats or product-specific
manners. It knows about bytes, ports, effects, browsers, single-file binaries
and self-updates.

## What is in the box

| Export | Purpose |
|--------|---------|
| `@shing.wong/sure-wasm-helper/wasm-loader` | `mountWasmCore()` — generic effect/feed reactor over ABI v1 (`sure_*`), plus a `CoreAbiAdapter` extension point for domain ABIs |
| `@shing.wong/sure-wasm-helper/loopback-host` | Static UI server with COOP/COEP + loopback WebSocket relay on a second port |
| `@shing.wong/sure-wasm-helper/wasi-socket` | Shell-out adapter for a WASI 0.2 `wasi-socket-server` component |
| `@shing.wong/sure-wasm-helper/updater` | Manifest check, verified download, executable swap and apply-update CLI |
| `@shing.wong/sure-wasm-helper/packager` | Build a Node SEA single-file binary with UI/core assets extracted to a cache |
| `@shing.wong/sure-wasm-helper/bench-cold` | Measure packaged-binary cold start against a budget |
| `@shing.wong/sure-wasm-helper/installer` | Render dependency-free `install.sh` / `install.ps1` for a release manifest |
| `@shing.wong/sure-wasm-helper/manifest` | Build and merge GitHub `latest.json` release fragments |

Runtime dependency: `ws` only. Node `>=22`.

## Install

```bash
npm install @shing.wong/sure-wasm-helper
```

## Minimal reactor

```ts
import { mountWasmCore } from "@shing.wong/sure-wasm-helper/wasm-loader";

const core = await mountWasmCore({
  wasmBytes: await readFile("core.wasm"),
  onEffect: async (effect) => {
    if (effect.kind === "echo") return { synthetic: true, received: effect.data };
    return { error: `unknown effect ${effect.kind}` };
  },
});

await core.drive();          // drain effects, feed results, repeat
core.feed("external.event", { hello: "world" });
await core.drive();          // drive again after external input
core.close();
```

A domain that already exports its own ABI can pass a `CoreAbiAdapter`
(`version`, `init`, `drain`, `feed`, optional `until`) instead of renaming its
exports; the handle still exposes the raw `instance`. See `docs/abi.md`.

Host writes use a reusable scratch region at the end of linear memory, so a
long-lived `feed()` loop does not grow memory once per call. A module that
grows or allocates its own heap should export
`sure_alloc(len: i32) -> i32`; the loader then writes only to that returned
pointer. Without it, a module that grows or allocates races the host for the
same bytes — exporting `sure_alloc` is the safe opt-in. Concurrent `drive()`
calls are serialized per handle (effects never run in parallel), and both
`drive()` and `feed()` after `close()` throw `E_WASM_CLOSED`.

## Loopback host

```ts
import { createLoopbackHost } from "@shing.wong/sure-wasm-helper/loopback-host";

const host = await createLoopbackHost({
  appName: "example",
  uiDir: "dist/ui",
  port: 0,
  relayPort: 0,
  noOpen: true,
  onHttp: async (req, res) => {
    if (new URL(req.url ?? "/", "http://x").pathname !== "/__health") return false;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return true;
  },
  onWsMessage: ({ data, isBinary, send }) => {
    send(isBinary ? data : { echo: data });
  },
  // Fires once per socket, including after terminate(); async errors are logged.
  onWsClose: ({ context, code, reason }) => {
    console.log("socket closed", code, reason, context);
  },
});

console.log(host.uiUrl, host.relayUrl);
await host.close();
```

The UI server sends `cross-origin-opener-policy: same-origin` and
`cross-origin-embedder-policy: require-corp`, which is what cross-origin
isolated browser features (OPFS sync handles, `SharedArrayBuffer`) require.

By default the WebSocket relay lives on a second loopback port and `relayUrl`
points at it. Pass `relayPort: false` for single-port mode: no second server is
created, upgrades are handled on the UI port, `host.relayPort` equals
`host.uiPort`, and `host.relayUrl` is `ws://<host>:<uiPort>/`. A plain HTTP GET
on that port still serves the UI (with COOP/COEP) rather than a 426 response.
`onWsClose` is called exactly once per accepted socket with
`{ context, req, code, reason }`; `reason` is UTF-8 decoded and empty when the
client sends none, and callback errors are logged without crashing the server.

## WASI sockets

```ts
import { createWasiSocketPort } from "@shing.wong/sure-wasm-helper/wasi-socket";

const port = createWasiSocketPort({
  componentPath: "socket.component.wasm",
  runtime: "wasmtime",
});

const result = await port.connect({
  address: "127.0.0.1:25",
  message: "EHLO example",
  timeoutMs: 30_000,
  maxBytes: 1024 * 1024,
});

const handle = await port.listen({
  address: "127.0.0.1:0",
  onLine: (line) => console.log(line),
  onError: (error) => console.error(error.code, error.message),
});
handle.close(); // SIGTERM
```

`WasiConnectOptions.maxBytes` (default 1 MiB) bounds the combined stdout and
stderr that `connect()` collects; a chunk that would exceed it kills the child
and rejects with `E_WASI_SOCKET_OVERFLOW`. `WasiListenOptions.onError` receives
async child errors as `E_WASI_SOCKET_FAILED`; the adapter always attaches an
`error` listener, so omitting the callback cannot crash the process.
`WasiSocketPortOptions.resolveImpl` overrides runtime discovery, primarily for
tests: combine `runtime: "no-such-runtime"` with
`resolveImpl: async () => "/mock/wasmtime"` and an injected `spawnImpl` to run
without wasmtime on the host.

## Packaging

```bash
npx sure-pack \
  --app example \
  --entry src/main.ts \
  --ui-dir dist/ui \
  --core core.wasm \
  --out dist/example \
  --no-args-args "serve --ui --ui-dir {uiDir}"
```

`--core` is optional. A package without a core embeds no `core/core.wasm`,
excludes it from the asset stamp, does not extract it, and does not set the core
environment variable. `--external <module>` (repeatable) passes a module to
esbuild as external, so it stays a runtime `require()` instead of being
inlined; the JSON config accepts an `external` array.

The produced binary is a Node SEA image. On first run it extracts `ui/*` (and
`core/core.wasm` when present) to a content-addressed cache
(`~/.cache/<app>/ui-<hash>`, `%LOCALAPPDATA%` on Windows, `XDG_CACHE_HOME`
respected) and exposes `SURE_APP_UI_DIR`, `SURE_APP_CORE_WASM` (only with a
core) and `SURE_APP_BUILD` to the entry. Extraction writes a
`<uiDir>.tmp-<pid>` directory and renames it into place only when complete, so
concurrent starts and interrupted runs never leave a partial live cache; a
stray partial `ui-*` directory is replaced, while a complete cache is reused
untouched. The env names are configurable (`--env-ui`, `--env-core`,
`--env-build`, `--env-launch`); the launch-args variable defaults to
`SURE_APP_LAUNCH_ARGS`.

## Self-update

```ts
import { createSelfUpdater, runApplyUpdateCli } from "@shing.wong/sure-wasm-helper/updater";

const updater = createSelfUpdater({
  appName: "example",
  manifestUrl: "https://example.invalid/latest.json",
  currentVersion: "0.1.0",
  currentBuild: process.env.SURE_APP_BUILD ?? "",
});

const update = await updater.check();
if (update.updateAvailable) await updater.download();
```

`apply()` refuses to replace `node` itself when the process runs from a source
checkout. The swap is performed by the downloaded binary running
`apply-update <pid> <target> --relaunch ...`; see `docs/design.md` (ADR-004).

Downloads stream to `<file>.part`, are hashed and counted while writing, and
are renamed into place only after SHA-256 and the manifest's optional `size`
match. A bad hash, wrong size or network error removes `.part` and leaves no
partial executable. `manifestUrl` and every `asset.url` must be `https:`;
plain `http:` is accepted only for loopback hosts (`127.0.0.1`, `localhost`,
`[::1]`, `::1`) and any other insecure URL fails with
`E_UPDATE_INSECURE_URL` before a fetch. If the helper and target live on
different filesystems (`EXDEV`), the swap falls back to copy + chmod + remove
of the source, then the same `.old` rollback sequence.

## Installers and release manifests

`./installer` renders two self-contained installers for an app that publishes a
`latest.json` release manifest. It validates every value before interpolating,
so a product name, repository or URL cannot become shell or PowerShell code.

```ts
import { writeInstallers } from "@shing.wong/sure-wasm-helper/installer";

await writeInstallers({
  app: "example",
  repo: "acme/example",
  binaryName: "example",
  defaultWindowsSubdir: "Programs\\example",
  outDir: "dist",
});
```

The generated `install.sh` is strict POSIX `sh`, requires only `curl` or `wget`
plus a SHA-256 tool, stages the replacement inside the destination directory
(so the rename is atomic and never crosses filesystems), and refuses to install
if the size or hash differs. The generated `install.ps1` runs on PowerShell 5.1
and 7+, enables TLS 1.2, uses `Invoke-WebRequest -UseBasicParsing` on 5.1,
renames a running `.exe` to `.old` instead of overwriting it, and updates the
User `PATH` through `[Environment]::SetEnvironmentVariable` (never `setx`).
Both scripts omit the HTTPS-only flags **only** when the caller passes an
explicit loopback `--manifest-url` / `-ManifestUrl`; production downloads stay
HTTPS-only, including redirects. CI verifies `install.sh` on Linux and
`install.ps1` on Windows; macOS remains detected by the script but is not
CI-verified in this milestone.

`./manifest` builds one platform fragment from a binary and merges fragments
into `latest.json`. `build` is read from `<binary> --version`, and `--build`
overrides it for a cross-built artifact that cannot run on the build host.

```bash
npx sure-manifest fragment --binary dist/example-linux-x64 --out dist/latest-linux.json \
  --version 1.2.3 --tag v1.2.3 --repo acme/example --platform linux --arch x64
npx sure-manifest merge --out dist/latest.json dist/latest-*.json
```

## Development

```bash
npm install
npm run build:fixtures      # regenerate fixtures/synthetic-core.wasm with wabt
npm run verify              # build + node --test + verify:docs
git config core.hooksPath githooks
```

The `githooks/pre-commit` hook runs the docs currency check and a fast test
subset. Documentation, ABI and error codes are part of the public contract:
read `AGENTS.md` before changing them.

## License

MIT. See `LICENSE`.
