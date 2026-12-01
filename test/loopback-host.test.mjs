// SPDX-License-Identifier: MIT
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { createLoopbackHost } from "../dist/loopback-host.js";

async function uiFixture() {
  const dir = await mkdtemp(join(tmpdir(), "sure-loopback-"));
  const body = `<!doctype html><html><body>${"x".repeat(1500)}</body></html>`;
  await writeFile(join(dir, "index.html"), body);
  await writeFile(join(dir, "app.js"), "console.log('app');");
  await writeFile(join(dir, "theme.css"), "body { color: black; }");
  return { dir, body };
}

function rawGet(port, path) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "GET" }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end();
  });
}

function nextMessage(ws) {
  return new Promise((resolve, reject) => {
    ws.once("message", (data, isBinary) => resolve({ data, isBinary }));
    ws.once("error", reject);
  });
}

test("loopback host serves the UI with COOP/COEP and a working relay", async (t) => {
  const { dir, body } = await uiFixture();
  const logs = [];
  const host = await createLoopbackHost({
    appName: "loopback-test",
    uiDir: dir,
    port: 0,
    relayPort: 0,
    noOpen: true,
    log: (message) => logs.push(message),
    onHttp: async (req, res) => {
      if (new URL(req.url ?? "/", "http://x").pathname !== "/__health") return false;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return true;
    },
    onWsUpgrade: () => ({ context: { token: "abc" } }),
    onWsMessage: ({ data, isBinary, context, send }) => {
      assert.deepEqual(context, { token: "abc" });
      send(isBinary ? data : { echo: data });
    },
  });
  t.after(() => host.close());

  assert.equal(typeof host.uiPort, "number");
  assert.notEqual(host.uiPort, 0);
  assert.notEqual(host.relayPort, 0);
  assert.equal(host.uiUrl, `http://127.0.0.1:${host.uiPort}/`);

  const page = await fetch(host.uiUrl);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cross-origin-opener-policy"), "same-origin");
  assert.equal(page.headers.get("cross-origin-embedder-policy"), "require-corp");
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.match(page.headers.get("content-type"), /text\/html/);
  assert.equal(await page.text(), body);

  const script = await fetch(new URL("app.js", host.uiUrl));
  assert.equal(script.status, 200);
  assert.match(script.headers.get("content-type"), /javascript/);

  const css = await fetch(new URL("theme.css", host.uiUrl));
  assert.match(css.headers.get("content-type"), /text\/css/);

  assert.equal((await fetch(new URL("__health", host.uiUrl))).status, 200);

  const relayGet = await fetch(host.relayUrl.replace(/^ws:/, "http:"));
  assert.equal(relayGet.status, 426);
  const relayBody = await relayGet.json();
  assert.equal(relayBody.uiUrl, host.uiUrl);
  assert.match(relayBody.message, new RegExp(`127\\.0\\.0\\.1:${host.uiPort}`));

  assert.equal(await rawGet(host.uiPort, "/%2e%2e%2fsecret"), 400);

  const textSocket = new WebSocket(host.relayUrl);
  await once(textSocket, "open");
  const textReply = nextMessage(textSocket);
  textSocket.send(JSON.stringify({ hello: "ws" }));
  const textMessage = await textReply;
  assert.equal(textMessage.isBinary, false);
  assert.deepEqual(JSON.parse(textMessage.data.toString()), { echo: { hello: "ws" } });
  textSocket.close();
  await once(textSocket, "close");

  const binarySocket = new WebSocket(host.relayUrl);
  await once(binarySocket, "open");
  const binaryReply = nextMessage(binarySocket);
  binarySocket.send(Buffer.from([1, 2, 3, 4]));
  const binaryMessage = await binaryReply;
  assert.equal(binaryMessage.isBinary, true);
  assert.deepEqual([...binaryMessage.data], [1, 2, 3, 4]);
  binarySocket.close();
  await once(binarySocket, "close");
});

test("missing ui directory warns but still starts the relay", async (t) => {
  const missing = join(tmpdir(), `sure-missing-${process.pid}-${Date.now()}`);
  const logs = [];
  const host = await createLoopbackHost({
    appName: "missing-test",
    uiDir: missing,
    port: 0,
    relayPort: 0,
    noOpen: true,
    log: (message) => logs.push(message),
  });
  t.after(() => host.close());

  assert.equal(logs.length, 1);
  assert.match(logs[0], /UI directory not found/);
  assert.equal((await fetch(host.uiUrl)).status, 404);
  assert.equal((await fetch(host.relayUrl.replace(/^ws:/, "http:"))).status, 426);
});

test("the static path helper refuses traversal", async () => {
  const { resolveUiFile } = await import("../dist/loopback-host.js");
  const base = join(tmpdir(), "ui-fixture");
  assert.equal(resolveUiFile(base, "/index.html"), join(base, "index.html"));
  assert.equal(resolveUiFile(base, "/../secret"), null);
  assert.equal(resolveUiFile(base, "/a/../../secret"), null);
});
