// SPDX-License-Identifier: MIT
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { createLoopbackHost, isPathWithin } from "../dist/loopback-host.js";

async function uiFixture() {
  const dir = await mkdtemp(join(tmpdir(), "sure-loopback-"));
  const body = `<!doctype html><html><body>${"x".repeat(1500)}</body></html>`;
  await writeFile(join(dir, "index.html"), body);
  await writeFile(join(dir, "app.js"), "console.log('app');");
  await writeFile(join(dir, "theme.css"), "body { color: black; }");
  await writeFile(join(dir, "site.webmanifest"), '{"name":"fixture"}');
  await writeFile(join(dir, "favicon.ico"), Buffer.from([0, 0, 1, 0]));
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

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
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

  const manifest = await fetch(new URL("site.webmanifest", host.uiUrl));
  assert.equal(manifest.headers.get("content-type"), "application/manifest+json; charset=utf-8");
  const icon = await fetch(new URL("favicon.ico", host.uiUrl));
  assert.equal(icon.headers.get("content-type"), "image/x-icon");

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

test("isPathWithin honours the requested separator", () => {
  assert.equal(isPathWithin("/data/ui", "/data/ui", "/"), true);
  assert.equal(isPathWithin("/data/ui", "/data/ui/index.html", "/"), true);
  assert.equal(isPathWithin("/data/ui", "/data/uix/index.html", "/"), false);
  assert.equal(isPathWithin("/data/ui", "/data", "/"), false);

  assert.equal(isPathWithin("C:\\ui", "C:\\ui", "\\"), true);
  assert.equal(isPathWithin("C:\\ui", "C:\\ui\\index.html", "\\"), true);
  assert.equal(isPathWithin("C:\\ui", "C:\\uix\\index.html", "\\"), false);
  assert.equal(isPathWithin("C:\\ui", "C:\\", "\\"), false);

  // A foreign separator must not turn a sibling into a child.
  assert.equal(isPathWithin("/data/ui", "/data/ui\\index.html", "/"), false);
  assert.equal(isPathWithin("C:\\ui", "C:\\ui/index.html", "\\"), false);
});

test("onWsClose fires once with context and decoded reason", async (t) => {
  const { dir } = await uiFixture();
  const closes = [];
  let markClosed;
  const closeSeen = new Promise((resolve) => {
    markClosed = resolve;
  });
  const host = await createLoopbackHost({
    appName: "close-test",
    uiDir: dir,
    port: 0,
    relayPort: 0,
    noOpen: true,
    log: () => {},
    onWsUpgrade: () => ({ context: { id: 7 } }),
    onWsMessage: ({ send }) => send("ok"),
    onWsClose: async (info) => {
      closes.push(info);
      if (closes.length === 1) {
        markClosed();
        // An async callback failure must be logged, not crash the server.
        throw new Error("intentional close failure");
      }
    },
  });
  t.after(() => host.close());

  const ws = new WebSocket(host.relayUrl);
  await once(ws, "open");
  ws.close(1000, "bye");
  await withTimeout(closeSeen, 2000, "onWsClose did not fire");
  await once(ws, "close");
  // Give a duplicate close callback a chance to arrive before asserting.
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(closes.length, 1);
  assert.equal(closes[0].code, 1000);
  assert.equal(closes[0].reason, "bye");
  assert.deepEqual(closes[0].context, { id: 7 });
  assert.equal(typeof closes[0].req?.headers?.host, "string");

  // The server is still healthy after the callback threw.
  assert.equal((await fetch(host.uiUrl)).status, 200);
});

test("close() terminates a connected client and resolves promptly", async () => {
  const { dir } = await uiFixture();
  const closes = [];
  const host = await createLoopbackHost({
    appName: "close-live-test",
    uiDir: dir,
    port: 0,
    relayPort: 0,
    noOpen: true,
    log: () => {},
    onWsUpgrade: () => ({ context: {} }),
    onWsClose: (info) => {
      closes.push(info);
    },
  });

  const ws = new WebSocket(host.relayUrl);
  await once(ws, "open");
  const clientClosed = once(ws, "close");

  await withTimeout(host.close(), 2000, "host.close() timed out with a live client");
  await withTimeout(clientClosed, 2000, "live client was not terminated");
  assert.equal(ws.readyState, WebSocket.CLOSED);
  // terminate() also emits close, so cleanup must run for a live client.
  assert.equal(closes.length, 1);
  assert.equal(closes[0].code, 1006);
});

test("relayPort: false serves UI and WebSocket on one port", async (t) => {
  const { dir, body } = await uiFixture();
  const host = await createLoopbackHost({
    appName: "single-port-test",
    uiDir: dir,
    port: 0,
    relayPort: false,
    noOpen: true,
    onWsUpgrade: () => ({ context: { single: true } }),
    onWsMessage: ({ data, isBinary, context, send }) => {
      assert.deepEqual(context, { single: true });
      send(isBinary ? data : { echo: data });
    },
  });
  t.after(() => host.close());

  assert.equal(host.relayPort, host.uiPort);
  assert.equal(host.relayUrl, `ws://127.0.0.1:${host.uiPort}/`);

  const page = await fetch(host.uiUrl);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cross-origin-opener-policy"), "same-origin");
  assert.equal(page.headers.get("cross-origin-embedder-policy"), "require-corp");
  assert.equal(await page.text(), body);

  // The former relay port is the UI port: GET serves the UI, never 426.
  const samePortGet = await fetch(`http://127.0.0.1:${host.relayPort}/`);
  assert.equal(samePortGet.status, 200);
  assert.match(samePortGet.headers.get("content-type"), /text\/html/);
  assert.notEqual(samePortGet.status, 426);
  await samePortGet.text();

  const ws = new WebSocket(host.relayUrl);
  await once(ws, "open");
  const reply = nextMessage(ws);
  ws.send(JSON.stringify({ one: "port" }));
  const message = await reply;
  assert.equal(message.isBinary, false);
  assert.deepEqual(JSON.parse(message.data.toString()), { echo: { one: "port" } });
  ws.close();
  await once(ws, "close");
});
