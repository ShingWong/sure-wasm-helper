// SPDX-License-Identifier: MIT
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildReleaseManifestFragment,
  mergeReleaseManifests,
  runSureManifestCli,
} from "../dist/manifest.js";
import { HelperError } from "../dist/wasm-loader.js";

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), "sure-manifest-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function fragment(dir, platform, overrides = {}) {
  const binary = join(dir, `app-${platform}-x64`);
  await writeFile(binary, `payload-${platform}`);
  return buildReleaseManifestFragment({
    binary,
    out: join(dir, `latest-${platform}.json`),
    version: "1.2.3",
    tag: "v1.2.3",
    repo: "acme/app",
    platform,
    arch: "x64",
    build: "abc123",
    released: "2026-01-01T00:00:00.000Z",
    ...overrides,
  });
}

function isError(code) {
  return (error) => error instanceof HelperError && error.code === code;
}

test("builds a fragment with size, sha256, tag URL, build and builtAt", async (t) => {
  const dir = await workspace(t);
  const binary = join(dir, "app-linux-x64");
  await writeFile(binary, "payload");
  const out = join(dir, "frag.json");
  const manifest = buildReleaseManifestFragment({
    binary,
    out,
    version: "1.2.3",
    tag: "v1.2.3",
    repo: "acme/app",
    platform: "linux",
    arch: "x64",
    assetName: "app-linux-x64",
    build: "abc123",
    released: "2026-01-01T00:00:00.000Z",
  });

  const asset = manifest.assets["linux-x64"];
  assert.equal(asset.url, "https://github.com/acme/app/releases/download/v1.2.3/app-linux-x64");
  assert.equal(asset.size, 7);
  assert.equal(asset.sha256, createHash("sha256").update("payload").digest("hex"));
  assert.equal(asset.build, "abc123");
  assert.equal(asset.builtAt, "2026-01-01T00:00:00.000Z");
  assert.deepEqual(JSON.parse(await readFile(out, "utf8")), manifest);
});

test(
  "reads the build stamp from the binary --version line",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = await workspace(t);
    const binary = join(dir, "fake-app");
    await writeFile(binary, '#!/bin/sh\necho "9.9.9 (build deadbeef)"\n');
    await chmod(binary, 0o755);
    const manifest = buildReleaseManifestFragment({
      binary,
      out: join(dir, "frag.json"),
      version: "9.9.9",
      tag: "v9.9.9",
      repo: "acme/app",
      platform: "linux",
      arch: "x64",
    });
    assert.equal(manifest.assets["linux-x64"].build, "deadbeef");
  },
);

test("a build override does not execute the binary", async (t) => {
  const dir = await workspace(t);
  const binary = join(dir, "not-executable");
  await writeFile(binary, "not a program");
  const manifest = buildReleaseManifestFragment({
    binary,
    out: join(dir, "frag.json"),
    version: "1.0.0",
    tag: "v1.0.0",
    repo: "acme/app",
    platform: "win32",
    arch: "x64",
    build: "cafebabe",
  });
  assert.equal(manifest.assets["win32-x64"].build, "cafebabe");
});

test("loopback asset URLs require the explicit test flag", async (t) => {
  const dir = await workspace(t);
  const binary = join(dir, "app");
  await writeFile(binary, "payload");
  const base = {
    binary,
    out: join(dir, "frag.json"),
    version: "1.0.0",
    tag: "v1.0.0",
    repo: "acme/app",
    platform: "linux",
    arch: "x64",
    build: "abc",
    url: "http://127.0.0.1:8080/app",
  };
  assert.throws(() => buildReleaseManifestFragment(base), isError("E_RELEASE_URL"));
  assert.equal(
    buildReleaseManifestFragment({ ...base, allowLoopback: true }).assets["linux-x64"].url,
    "http://127.0.0.1:8080/app",
  );
  assert.throws(
    () =>
      buildReleaseManifestFragment({
        ...base,
        allowLoopback: true,
        url: "http://example.com/app",
      }),
    isError("E_RELEASE_URL"),
  );
});

test("merges fragments, keeps the newest released and preserves builtAt", async (t) => {
  const dir = await workspace(t);
  const linux = await fragment(dir, "linux", { released: "2026-01-01T00:00:00.000Z" });
  const win = await fragment(dir, "win32", { released: "2026-02-01T00:00:00.000Z" });
  const merged = mergeReleaseManifests([linux, win]);
  assert.equal(merged.version, "1.2.3");
  assert.equal(merged.released, "2026-02-01T00:00:00.000Z");
  assert.deepEqual(Object.keys(merged.assets).sort(), ["linux-x64", "win32-x64"]);
  assert.equal(merged.assets["linux-x64"].builtAt, "2026-01-01T00:00:00.000Z");
  assert.equal(merged.assets["win32-x64"].builtAt, "2026-02-01T00:00:00.000Z");
});

test("merge rejects version drift and duplicate platform keys", async (t) => {
  const dir = await workspace(t);
  const linux = await fragment(dir, "linux");
  const win = await fragment(dir, "win32");
  assert.throws(
    () => mergeReleaseManifests([linux, { ...win, version: "2.0.0" }]),
    isError("E_RELEASE_MANIFEST"),
  );
  assert.throws(() => mergeReleaseManifests([linux, linux]), isError("E_RELEASE_MANIFEST"));
});

test("merge rejects malformed assets", async (t) => {
  const dir = await workspace(t);
  const linux = await fragment(dir, "linux");
  const key = "linux-x64";
  const mutate = (patch) => ({
    ...linux,
    assets: { [key]: { ...linux.assets[key], ...patch } },
  });
  assert.throws(() => mergeReleaseManifests([mutate({ sha256: "abc" })]), isError("E_RELEASE_MANIFEST"));
  assert.throws(() => mergeReleaseManifests([mutate({ size: 0 })]), isError("E_RELEASE_MANIFEST"));
  assert.throws(
    () => mergeReleaseManifests([mutate({ url: "http://example.com/app" })]),
    isError("E_RELEASE_URL"),
  );
});

test("fragment validation rejects unsafe tags, repos, versions and names", async (t) => {
  const dir = await workspace(t);
  const binary = join(dir, "app");
  await writeFile(binary, "payload");
  const base = {
    binary,
    out: join(dir, "frag.json"),
    version: "1.0.0",
    tag: "v1.0.0",
    repo: "acme/app",
    platform: "linux",
    arch: "x64",
    build: "abc",
  };
  assert.throws(() => buildReleaseManifestFragment({ ...base, tag: "../x" }), isError("E_RELEASE_ARG"));
  assert.throws(() => buildReleaseManifestFragment({ ...base, repo: "acme/.." }), isError("E_RELEASE_ARG"));
  assert.throws(
    () => buildReleaseManifestFragment({ ...base, version: "1 2" }),
    isError("E_RELEASE_ARG"),
  );
  assert.throws(
    () => buildReleaseManifestFragment({ ...base, assetName: "a/b" }),
    isError("E_RELEASE_ARG"),
  );
});

test("the CLI writes a fragment and merges it", async (t) => {
  const dir = await workspace(t);
  const binary = join(dir, "app-linux-x64");
  await writeFile(binary, "payload");
  const frag = join(dir, "frag.json");
  const out = join(dir, "latest.json");
  assert.equal(
    runSureManifestCli([
      "fragment",
      "--binary",
      binary,
      "--out",
      frag,
      "--version",
      "1.2.3",
      "--tag",
      "v1.2.3",
      "--repo",
      "acme/app",
      "--platform",
      "linux",
      "--arch",
      "x64",
      "--build",
      "abc123",
    ]),
    0,
  );
  assert.equal(runSureManifestCli(["merge", "--out", out, frag]), 0);
  const merged = JSON.parse(await readFile(out, "utf8"));
  assert.equal(merged.version, "1.2.3");
  assert.ok(merged.assets["linux-x64"]);
});

test("the CLI returns 1 for invalid input and 0 for help", () => {
  assert.equal(runSureManifestCli(["--help"]), 0);
  assert.equal(runSureManifestCli(["nope"]), 1);
});
