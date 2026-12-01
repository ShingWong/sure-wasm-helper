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

The produced binary is a Node SEA image. On first run it extracts `ui/*` and
`core/core.wasm` to a content-addressed cache (`~/.cache/<app>/ui-<hash>`,
`%LOCALAPPDATA%` on Windows, `XDG_CACHE_HOME` respected) and exposes
`SURE_APP_UI_DIR`, `SURE_APP_CORE_WASM` and `SURE_APP_BUILD` to the entry. The
names are configurable (`--env-ui`, `--env-core`, `--env-build`,
`--env-launch`); the launch-args variable defaults to `SURE_APP_LAUNCH_ARGS`.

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
