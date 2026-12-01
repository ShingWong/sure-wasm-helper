// SPDX-License-Identifier: MIT
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { argsFor, createWasiSocketPort } from "../dist/wasi-socket.js";

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;

  kill() {
    this.killed = true;
    return true;
  }
}

async function component() {
  const dir = await mkdtemp(join(tmpdir(), "sure-wasi-"));
  const path = join(dir, "socket.component.wasm");
  await writeFile(path, Buffer.from([0, 97, 115, 109]));
  return path;
}

test("argsFor builds connect flags including TLS", () => {
  assert.deepEqual(
    argsFor("connect", {
      componentPath: "/c/socket.wasm",
      address: "127.0.0.1:25",
      message: "EHLO test",
      tls: true,
    }),
    [
      "run",
      "-S",
      "cli=y",
      "-S",
      "tcp=y",
      "-S",
      "allow-ip-name-lookup=y",
      "-S",
      "inherit-network=y",
      "-S",
      "tls=y",
      "/c/socket.wasm",
      "connect",
      "127.0.0.1:25",
      "EHLO test",
    ],
  );
});

test("argsFor builds listen flags without TLS or a message", () => {
  assert.deepEqual(
    argsFor("listen", { componentPath: "/c/socket.wasm", address: "127.0.0.1:0" }),
    [
      "run",
      "-S",
      "cli=y",
      "-S",
      "tcp=y",
      "-S",
      "allow-ip-name-lookup=y",
      "-S",
      "inherit-network=y",
      "/c/socket.wasm",
      "listen",
      "127.0.0.1:0",
    ],
  );
});

test("connect spawns the runtime with the component arguments", async () => {
  const componentPath = await component();
  const calls = [];
  const port = createWasiSocketPort({
    componentPath,
    runtime: process.execPath,
    env: { SURE_TEST: "1" },
    spawnImpl(command, args, options) {
      calls.push({ command, args, options });
      const child = new FakeChild();
      process.nextTick(() => {
        child.stdout.write("220 ready\n");
        child.stderr.write("note\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0);
      });
      return child;
    },
  });

  assert.equal(await port.available(), true);
  const result = await port.connect({ address: "127.0.0.1:9", message: "PING", timeoutMs: 500 });
  assert.deepEqual(result, { connected: true, reply: "220 ready\n", stderr: "note\n" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, process.execPath);
  assert.deepEqual(calls[0].args.slice(0, 9), [
    "run",
    "-S",
    "cli=y",
    "-S",
    "tcp=y",
    "-S",
    "allow-ip-name-lookup=y",
    "-S",
    "inherit-network=y",
  ]);
  assert.equal(calls[0].args.at(-4), componentPath);
  assert.equal(calls[0].args.at(-3), "connect");
  assert.equal(calls[0].args.at(-2), "127.0.0.1:9");
  assert.equal(calls[0].args.at(-1), "PING");
  assert.equal(calls[0].options.env.SURE_TEST, "1");
});

test("connect reports a non-zero exit as connected:false", async () => {
  const componentPath = await component();
  const port = createWasiSocketPort({
    componentPath,
    runtime: process.execPath,
    spawnImpl() {
      const child = new FakeChild();
      process.nextTick(() => {
        child.stderr.write("refused\n");
        child.emit("close", 1);
      });
      return child;
    },
  });
  const result = await port.connect({ address: "127.0.0.1:9", timeoutMs: 500 });
  assert.equal(result.connected, false);
  assert.equal(result.stderr, "refused\n");
});

test("connect kills the child and rejects E_WASI_SOCKET_TIMEOUT", async () => {
  const componentPath = await component();
  let child;
  const port = createWasiSocketPort({
    componentPath,
    runtime: process.execPath,
    spawnImpl() {
      child = new FakeChild();
      return child;
    },
  });
  await assert.rejects(
    port.connect({ address: "127.0.0.1:9", timeoutMs: 30 }),
    (error) => error.code === "E_WASI_SOCKET_TIMEOUT",
  );
  assert.equal(child.killed, true);
});

test("missing component rejects E_WASI_SOCKET_UNAVAILABLE", async () => {
  const port = createWasiSocketPort({
    componentPath: "/nonexistent/socket.component.wasm",
    runtime: process.execPath,
  });
  assert.equal(await port.available(), false);
  await assert.rejects(
    port.connect({ address: "127.0.0.1:9" }),
    (error) => error.code === "E_WASI_SOCKET_UNAVAILABLE",
  );
});

test("listen streams stdout lines and closes the child", async () => {
  const componentPath = await component();
  let child;
  const port = createWasiSocketPort({
    componentPath,
    runtime: process.execPath,
    spawnImpl() {
      child = new FakeChild();
      process.nextTick(() => {
        child.stdout.write("line one\r\nline");
        child.stdout.write(" two\n");
      });
      return child;
    },
  });
  const lines = [];
  const handle = await port.listen({ address: "127.0.0.1:0", onLine: (line) => lines.push(line) });
  await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(lines, ["line one", "line two"]);
  handle.close();
  assert.equal(child.killed, true);
});

test("connect resolves the runtime through resolveImpl once", async () => {
  const componentPath = await component();
  const commands = [];
  let resolveCalls = 0;
  const port = createWasiSocketPort({
    componentPath,
    runtime: "no-such-runtime",
    resolveImpl: async (runtime) => {
      resolveCalls += 1;
      assert.equal(runtime, "no-such-runtime");
      return "/mock/wasmtime";
    },
    spawnImpl(command) {
      commands.push(command);
      const child = new FakeChild();
      process.nextTick(() => {
        child.stdout.write("250 ok\n");
        child.emit("close", 0);
      });
      return child;
    },
  });
  const result = await port.connect({ address: "127.0.0.1:9", timeoutMs: 500 });
  assert.equal(result.connected, true);
  assert.equal(result.reply, "250 ok\n");
  assert.equal(resolveCalls, 1);
  assert.deepEqual(commands, ["/mock/wasmtime"]);
});

test("connect rejects E_WASI_SOCKET_OVERFLOW and kills on stdout growth", async () => {
  const componentPath = await component();
  let child;
  const port = createWasiSocketPort({
    componentPath,
    runtime: process.execPath,
    spawnImpl() {
      child = new FakeChild();
      process.nextTick(() => child.stdout.write("x".repeat(40)));
      return child;
    },
  });
  await assert.rejects(
    port.connect({ address: "127.0.0.1:9", timeoutMs: 1000, maxBytes: 16 }),
    (error) =>
      error.code === "E_WASI_SOCKET_OVERFLOW" &&
      error.message.includes("16") &&
      error.message.includes("stdout"),
  );
  assert.equal(child.killed, true);
});

test("connect rejects E_WASI_SOCKET_OVERFLOW on stderr growth", async () => {
  const componentPath = await component();
  let child;
  const port = createWasiSocketPort({
    componentPath,
    runtime: process.execPath,
    spawnImpl() {
      child = new FakeChild();
      process.nextTick(() => child.stderr.write("e".repeat(40)));
      return child;
    },
  });
  await assert.rejects(
    port.connect({ address: "127.0.0.1:9", timeoutMs: 1000, maxBytes: 16 }),
    (error) =>
      error.code === "E_WASI_SOCKET_OVERFLOW" &&
      error.message.includes("16") &&
      error.message.includes("stderr"),
  );
  assert.equal(child.killed, true);
});

test("listen forwards an async child error to onError", async () => {
  const componentPath = await component();
  let child;
  const port = createWasiSocketPort({
    componentPath,
    runtime: process.execPath,
    spawnImpl() {
      child = new FakeChild();
      process.nextTick(() => child.emit("error", new Error("spawn boom")));
      return child;
    },
  });
  const errors = [];
  const lines = [];
  const handle = await port.listen({
    address: "127.0.0.1:0",
    onLine: (line) => lines.push(line),
    onError: (error) => errors.push(error),
  });
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, "E_WASI_SOCKET_FAILED");
  assert.match(errors[0].message, /spawn boom/);
  assert.deepEqual(lines, []);
  handle.close();
});

test("listen tolerates an async child error without an onError callback", async () => {
  const componentPath = await component();
  let child;
  const port = createWasiSocketPort({
    componentPath,
    runtime: process.execPath,
    spawnImpl() {
      child = new FakeChild();
      process.nextTick(() => child.emit("error", new Error("ignored boom")));
      return child;
    },
  });
  const lines = [];
  const handle = await port.listen({
    address: "127.0.0.1:0",
    onLine: (line) => lines.push(line),
  });
  await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(lines, []);
  handle.close();
});

test("listen flushes a trailing line without a newline and strips CR", async () => {
  const componentPath = await component();
  const port = createWasiSocketPort({
    componentPath,
    runtime: process.execPath,
    spawnImpl() {
      const child = new FakeChild();
      process.nextTick(() => {
        child.stdout.write("first\nlast\r");
        process.nextTick(() => child.emit("close", 0));
      });
      return child;
    },
  });
  const lines = [];
  const handle = await port.listen({ address: "127.0.0.1:0", onLine: (line) => lines.push(line) });
  await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(lines, ["first", "last"]);
  handle.close();
});

test("listen does not emit an empty line for a trailing bare CR", async () => {
  const componentPath = await component();
  const port = createWasiSocketPort({
    componentPath,
    runtime: process.execPath,
    spawnImpl() {
      const child = new FakeChild();
      process.nextTick(() => {
        child.stdout.write("only\n\r");
        process.nextTick(() => child.emit("close", 0));
      });
      return child;
    },
  });
  const lines = [];
  const handle = await port.listen({ address: "127.0.0.1:0", onLine: (line) => lines.push(line) });
  await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(lines, ["only"]);
  handle.close();
});
