// SPDX-License-Identifier: MIT
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyUpdateSwap, createSelfUpdater } from "../dist/updater.js";

const payload = Buffer.from("#!/bin/sh\necho new-build\n");
const payloadSha = createHash("sha256").update(payload).digest("hex");
const assetKey = `${process.platform}-${process.arch === "arm64" ? "arm64" : "x64"}`;

async function releaseServer() {
  let sha = payloadSha;
  let size = payload.length;
  let assetUrl = null;
  const server = createServer((req, res) => {
    if (req.url === "/latest.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          version: "0.2.0",
          assets: {
            [assetKey]: {
              build: "build-new",
              url: assetUrl ?? `http://127.0.0.1:${server.address().port}/app.bin`,
              sha256: sha,
              size,
            },
          },
        }),
      );
      return;
    }
    if (req.url === "/app.bin") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(payload);
      return;
    }
    res.writeHead(404).end("not found");
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    server,
    url: `http://127.0.0.1:${server.address().port}/latest.json`,
    setSha(value) {
      sha = value;
    },
    setSize(value) {
      size = value;
    },
    setAssetUrl(value) {
      assetUrl = value;
    },
  };
}

test("updater check and verified download", async (t) => {
  const release = await releaseServer();
  t.after(() => release.server.close());
  const downloads = await mkdtemp(join(tmpdir(), "sure-downloads-"));
  const updater = createSelfUpdater({
    appName: "example",
    manifestUrl: release.url,
    currentVersion: "0.1.0",
    currentBuild: "build-old",
    downloadsDir: downloads,
  });

  const check = await updater.check();
  assert.equal(check.ok, true);
  assert.equal(check.current, "build-old");
  assert.equal(check.latest, "build-new");
  assert.equal(check.updateAvailable, true);
  assert.equal(check.asset.sha256, payloadSha);

  const downloaded = await updater.download();
  assert.equal(downloaded.ok, true);
  assert.equal(downloaded.sha256, payloadSha);
  assert.equal(downloaded.build, "build-new");
  assert.deepEqual(await readFile(downloaded.path), payload);
  assert.equal(downloaded.bytes, payload.length);
  assert.equal(existsSync(`${downloaded.path}.part`), false);
  if (process.platform !== "win32") {
    assert.equal((await stat(downloaded.path)).mode & 0o777, 0o755);
  }
});

test("a bad SHA aborts and deletes both the download and .part", async (t) => {
  const release = await releaseServer();
  t.after(() => release.server.close());
  release.setSha("0".repeat(64));
  const downloads = await mkdtemp(join(tmpdir(), "sure-downloads-bad-"));
  const updater = createSelfUpdater({
    appName: "example",
    manifestUrl: release.url,
    currentVersion: "0.1.0",
    currentBuild: "build-old",
    downloadsDir: downloads,
  });

  const downloaded = await updater.download();
  assert.equal(downloaded.ok, false);
  assert.equal(downloaded.code, "E_UPDATE_CHECKSUM");
  assert.equal(existsSync(join(downloads, "app.bin")), false);
  assert.equal(existsSync(join(downloads, "app.bin.part")), false);
});

test("a size mismatch aborts and deletes both the download and .part", async (t) => {
  const release = await releaseServer();
  t.after(() => release.server.close());
  release.setSize(payload.length + 1);
  const downloads = await mkdtemp(join(tmpdir(), "sure-downloads-size-"));
  const updater = createSelfUpdater({
    appName: "example",
    manifestUrl: release.url,
    currentVersion: "0.1.0",
    currentBuild: "build-old",
    downloadsDir: downloads,
  });

  const downloaded = await updater.download();
  assert.equal(downloaded.ok, false);
  assert.equal(downloaded.code, "E_UPDATE_CHECKSUM");
  assert.match(String(downloaded.error), /size mismatch/);
  assert.equal(existsSync(join(downloads, "app.bin")), false);
  assert.equal(existsSync(join(downloads, "app.bin.part")), false);
});

test("a non-loopback plain-HTTP manifest is rejected before fetching", async () => {
  let fetched = false;
  const updater = createSelfUpdater({
    appName: "example",
    manifestUrl: "http://example.com/latest.json",
    currentVersion: "0.1.0",
    currentBuild: "build-old",
    fetchImpl: async () => {
      fetched = true;
      throw new Error("must not fetch an insecure manifest");
    },
  });
  const check = await updater.check();
  assert.equal(check.ok, false);
  assert.equal(check.code, "E_UPDATE_INSECURE_URL");
  assert.equal(fetched, false);
});

test("a non-loopback plain-HTTP asset is rejected before fetching", async (t) => {
  const release = await releaseServer();
  t.after(() => release.server.close());
  release.setAssetUrl("http://example.com/app.bin");
  const downloads = await mkdtemp(join(tmpdir(), "sure-downloads-http-"));
  const updater = createSelfUpdater({
    appName: "example",
    manifestUrl: release.url,
    currentVersion: "0.1.0",
    currentBuild: "build-old",
    downloadsDir: downloads,
    fetchImpl: async (input, init) => {
      if (String(input).includes("example.com")) {
        throw new Error("must not fetch an insecure asset");
      }
      return fetch(input, init);
    },
  });

  const downloaded = await updater.download();
  assert.equal(downloaded.ok, false);
  assert.equal(downloaded.code, "E_UPDATE_INSECURE_URL");
  assert.equal(existsSync(join(downloads, "app.bin")), false);
  assert.equal(existsSync(join(downloads, "app.bin.part")), false);
});

test("a local build newer than the published release is not offered", async (t) => {
  // A release manifest with a build date older than the local build.
  const server = createServer((req, res) => {
    if (req.url !== "/latest.json") return res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        version: "0.1.0",
        assets: {
          [assetKey]: {
            build: "older-build",
            url: `http://127.0.0.1:${server.address().port}/app.bin`,
            sha256: payloadSha,
            size: payload.length,
            builtAt: "2026-11-28T12:00:00.000Z",
          },
        },
      }),
    );
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const updater = createSelfUpdater({
    appName: "example",
    manifestUrl: `http://127.0.0.1:${server.address().port}/latest.json`,
    currentVersion: "0.1.0",
    currentBuild: "local-build",
    currentBuiltAt: "2026-11-28T13:00:00.000Z",
  });
  const check = await updater.check();
  assert.equal(check.ok, true);
  assert.equal(check.updateAvailable, false);
  assert.match(String(check.reason), /newer than the published release/);
});

test("an invalid pid fails with E_UPDATE_INVALID_PID", async () => {
  await assert.rejects(
    applyUpdateSwap({ pid: 0, target: "/tmp/never-used" }),
    (error) => error.code === "E_UPDATE_INVALID_PID",
  );
});

test("apply refuses to replace node itself with E_UPDATE_SOURCE_CHECKOUT", async () => {
  const updater = createSelfUpdater({
    appName: "example",
    manifestUrl: "http://127.0.0.1:1/unreachable.json",
    currentVersion: "0.1.0",
    currentBuild: "build-old",
    execPath: "/usr/bin/node",
  });
  const result = await updater.apply();
  assert.equal(result.ok, false);
  assert.equal(result.code, "E_UPDATE_SOURCE_CHECKOUT");
  assert.match(result.error, /cannot replace itself/);
});

test("applyUpdateSwap replaces the target and keeps .old", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sure-swap-"));
  const target = join(dir, "example-app");
  const helper = join(dir, "downloaded-helper");
  await writeFile(target, "old-build");
  await writeFile(helper, "new-build");
  await chmod(helper, 0o755);

  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 40)"], { stdio: "ignore" });
  await once(child, "exit");

  const result = await applyUpdateSwap({
    pid: child.pid,
    target,
    execPath: helper,
    waitMs: 2000,
    pollMs: 10,
  });
  assert.equal(result.ok, true);
  assert.equal(result.backup, `${target}.old`);
  assert.equal(await readFile(target, "utf8"), "new-build");
  assert.equal(await readFile(`${target}.old`, "utf8"), "old-build");
  if (process.platform !== "win32") {
    assert.equal((await stat(target)).mode & 0o777, 0o755);
  }
});

test("applyUpdateSwap falls back to copy on EXDEV and removes the helper source", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sure-swap-exdev-"));
  const target = join(dir, "example-app");
  const helper = join(dir, "downloaded-helper");
  await writeFile(target, "old-build");
  await writeFile(helper, "new-build");
  await chmod(helper, 0o755);

  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 40)"], { stdio: "ignore" });
  await once(child, "exit");

  let renameCalls = 0;
  const result = await applyUpdateSwap({
    pid: child.pid,
    target,
    execPath: helper,
    waitMs: 2000,
    pollMs: 10,
    renameImpl: async (from, to) => {
      renameCalls += 1;
      assert.equal(from, helper);
      assert.equal(to, `${target}.new`);
      throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
    },
  });

  assert.equal(renameCalls, 1);
  assert.equal(result.ok, true);
  assert.equal(await readFile(target, "utf8"), "new-build");
  assert.equal(await readFile(`${target}.old`, "utf8"), "old-build");
  assert.equal(existsSync(helper), false);
  if (process.platform !== "win32") {
    assert.equal((await stat(target)).mode & 0o777, 0o755);
  }
});

test("applyUpdateSwap times out while the old process is alive", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sure-swap-wait-"));
  const target = join(dir, "example-app");
  const helper = join(dir, "downloaded-helper");
  await writeFile(target, "old-build");
  await writeFile(helper, "new-build");

  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  try {
    await once(child, "spawn");
    await assert.rejects(
      applyUpdateSwap({
        pid: child.pid,
        target,
        execPath: helper,
        waitMs: 80,
        pollMs: 10,
      }),
      (error) => error.code === "E_UPDATE_WAIT_TIMEOUT",
    );
    assert.equal(await readFile(target, "utf8"), "old-build");
  } finally {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
});
