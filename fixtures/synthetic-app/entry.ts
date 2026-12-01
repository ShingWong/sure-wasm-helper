// SPDX-License-Identifier: MIT
// Tiny synthetic application used only by the packaging/cold-start tests.
// It exercises the public loopback host and WASM loader, not a domain.

import { readFileSync } from "node:fs";
import { createLoopbackHost } from "../../src/loopback-host.ts";
import { mountWasmCore } from "../../src/wasm-loader.ts";

const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) {
  console.log("sure-synthetic 0.1.0");
  process.exit(0);
}

async function main(): Promise<void> {
  const uiDir = process.env["SURE_APP_UI_DIR"] ?? "fixtures/synthetic-app/ui";
  const corePath = process.env["SURE_APP_CORE_WASM"];
  if (!corePath) {
    console.error("synthetic: SURE_APP_CORE_WASM is not set");
    process.exit(1);
  }

  const portAt = args.indexOf("--port");
  const port = portAt === -1 ? 0 : Number(args[portAt + 1]);
  const relayAt = args.indexOf("--relay-port");
  const relayPort = relayAt === -1 ? 0 : Number(args[relayAt + 1]);
  const noOpen = args.includes("--no-open");

  const core = await mountWasmCore({
    wasmBytes: readFileSync(corePath),
    onEffect: (effect) => ({ synthetic: true, kind: effect.kind, received: effect.data }),
  });
  const processed = await core.drive();
  if (processed === 0) {
    console.error("synthetic: core produced no effects");
    process.exit(1);
  }

  const host = await createLoopbackHost({
    appName: "sure-synthetic",
    uiDir,
    port,
    relayPort,
    noOpen,
    onWsMessage: ({ data, isBinary, send }) => {
      send(isBinary ? data : { echo: data });
    },
  });

  console.log(`UI on http://127.0.0.1:${host.uiPort}`);
  console.log(`relay ws://127.0.0.1:${host.relayPort}`);

  const shutdown = (): void => {
    core.close();
    void host.close().then(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void main();
