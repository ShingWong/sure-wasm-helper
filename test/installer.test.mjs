// SPDX-License-Identifier: MIT
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  renderInstallPs1,
  renderInstallSh,
  runSureInstallerCli,
  validateInstallerOptions,
  writeInstallers,
} from "../dist/installer.js";
import { HelperError } from "../dist/wasm-loader.js";

const BINARY = "#!/bin/sh\necho \"1.2.3 (build abc123)\"\n";

function isError(code) {
  return (error) => error instanceof HelperError && error.code === code;
}

function options(overrides = {}) {
  return { app: "demo", repo: "acme/demo", verifyArgs: ["--version"], ...overrides };
}

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), "sure-installer-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function serve(t, files) {
  const server = createServer((request, response) => {
    const name = decodeURIComponent((request.url ?? "/").replace(/^\//, ""));
    const body = files[name];
    if (body === undefined) {
      response.writeHead(404);
      response.end("not found");
      return;
    }
    response.writeHead(200, {
      "content-type": name.endsWith(".json") ? "application/json" : "application/octet-stream",
    });
    response.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  return { url: (name) => `http://127.0.0.1:${port}/${name}` };
}

function assetFor(url, binary = BINARY) {
  return {
    url,
    sha256: createHash("sha256").update(binary).digest("hex"),
    size: Buffer.byteLength(binary),
    build: "abc123",
  };
}

function runPs(script, args, shell = "powershell.exe", env = {}) {
  return new Promise((resolve) => {
    const child = spawn(shell, [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      script,
      ...args,
    ], {
      env: { ...process.env, ...env },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 60000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ status: 127, stdout, stderr: String(error) });
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

function runSh(script, args, env = {}, command = "sh") {
  return new Promise((resolve) => {
    const child = spawn(command, [script, ...args], {
      env: { ...process.env, SURE_INSTALL_OS: "linux", SURE_INSTALL_ARCH: "x64", ...env },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 30000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

test("validation rejects every unsafe option", () => {
  assert.throws(() => validateInstallerOptions(options({ app: "Bad" })), isError("E_INSTALLER_ARG"));
  assert.throws(() => validateInstallerOptions(options({ repo: "acme/.." })), isError("E_INSTALLER_ARG"));
  assert.throws(
    () => validateInstallerOptions(options({ binaryName: "bin/name" })),
    isError("E_INSTALLER_ARG"),
  );
  for (const bad of [
    "http://example.com/latest.json",
    "https://example.com/a b.json",
    "https://example.com/'x.json",
    "https://example.com/`x.json",
    "https://example.com/$x.json",
    "https://example.com/;x.json",
  ]) {
    assert.throws(
      () => validateInstallerOptions(options({ manifestUrl: bad })),
      isError("E_INSTALLER_ARG"),
      bad,
    );
  }
  assert.throws(
    () => validateInstallerOptions(options({ tagManifestUrlTemplate: "https://x/latest.json" })),
    isError("E_INSTALLER_ARG"),
  );
  assert.throws(
    () =>
      validateInstallerOptions({
        ...options(),
        tagManifestUrlTemplate: "https://x/{tag}/{tag}/latest.json",
      }),
    isError("E_INSTALLER_ARG"),
  );
  for (const bad of ["relative/bin", "$HOME/../etc", "$HOME/a b", "$(id)", "/usr/local/../x"]) {
    assert.throws(
      () => validateInstallerOptions(options({ defaultPosixDir: bad })),
      isError("E_INSTALLER_ARG"),
      bad,
    );
  }
  for (const bad of ["..\\foo", "C:\\foo", "a/../b"]) {
    assert.throws(
      () => validateInstallerOptions(options({ defaultWindowsSubdir: bad })),
      isError("E_INSTALLER_ARG"),
      bad,
    );
  }
  assert.throws(
    () => validateInstallerOptions(options({ verifyArgs: ["--version; rm -rf /"] })),
    isError("E_INSTALLER_ARG"),
  );
  assert.doesNotThrow(() =>
    validateInstallerOptions(
      options({
        defaultPosixDir: "/usr/local/demo",
        defaultWindowsSubdir: "Programs\\demo",
      }),
    ),
  );
});

test("install.sh is strict POSIX and keeps the HTTPS lock in production", () => {
  const sh = renderInstallSh(options());
  assert.match(sh, /^#!\/bin\/sh\n# SPDX-License-Identifier: MIT\n/);
  assert.match(sh, /main "\$@"\n$/);
  assert.doesNotMatch(sh, /(^|\n)\s*\[\[ /);
  assert.doesNotMatch(sh, /pipefail/);
  assert.doesNotMatch(sh, /(^|\n)\s*local[ \t]/);
  assert.match(sh, /--proto '=https'/);
  assert.match(sh, /--proto-redir '=https'/);
  assert.match(sh, /_si_loopback=1/);
  assert.doesNotMatch(sh, /@@|<LB>|<RB>/);
});

test(
  "install.sh parses under dash and bash --posix",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = await workspace(t);
    const script = join(dir, "install.sh");
    await writeFile(script, renderInstallSh(options()));
    for (const [tool, args] of [
      ["dash", ["-n", script]],
      ["bash", ["--posix", "-n", script]],
    ]) {
      try {
        execFileSync(tool, args, { stdio: "pipe" });
      } catch (error) {
        if (error?.code === "ENOENT") continue;
        throw error;
      }
    }
  },
);

test("install.ps1 keeps the click-to-install path and never prunes its parent", () => {
  const ps1 = renderInstallPs1(
    options({ app: "sure-mail", repo: "ShingWong/sure-mail", defaultWindowsSubdir: "Programs\\sure-mail" }),
  );
  assert.match(ps1, /^# SPDX-License-Identifier: MIT\n/);
  assert.match(ps1, /^\s*param\(/m);
  assert.match(ps1, /Set-StrictMode -Version Latest/);
  assert.match(ps1, /sureDefaultSubdir = 'Programs\\sure-mail'/);
  assert.match(ps1, /Invoke-SureInstall\s*$/m);
  assert.doesNotMatch(ps1, /Remove-Item[^\n]*\$installDir/);
  assert.doesNotMatch(ps1, /Split-Path[^\n]*\$installDir/);
  assert.doesNotMatch(ps1, /Get-FileHash/);
  assert.match(ps1, /Get-SureSha256/);
  assert.doesNotMatch(ps1, /@@/);
});

test(
  "install.ps1 parses under PowerShell 5.1 and 7",
  { skip: process.platform !== "win32" },
  async (t) => {
    const dir = await workspace(t);
    const script = join(dir, "install.ps1");
    await writeFile(script, renderInstallPs1(options()));
    const quoted = script.replaceAll("'", "''");
    const command =
      `$t=$null;$e=$null;` +
      `[System.Management.Automation.Language.Parser]::ParseFile('${quoted}',[ref]$t,[ref]$e)|Out-Null;` +
      `if ($e.Count -gt 0) { $e | ForEach-Object { Write-Error $_.Message }; exit 1 }`;
    for (const shell of ["powershell.exe", "pwsh"]) {
      try {
        execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", command], {
          stdio: "pipe",
        });
      } catch (error) {
        if (error?.code === "ENOENT") continue;
        throw error;
      }
    }
  },
);

test(
  "install.ps1 installs, rejects a bad hash, uninstalls and honors env vars",
  { skip: process.platform !== "win32" },
  async (t) => {
    const dir = await workspace(t);
    const script = join(dir, "install.ps1");
    await writeFile(
      script,
      renderInstallPs1(options({ app: "sure-mail", repo: "acme/sure-mail" })),
    );
    const payloadPath = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "where.exe");
    const payload = await readFile(payloadPath);
    const sha = createHash("sha256").update(payload).digest("hex");
    const arch = process.arch === "arm64" ? "arm64" : "x64";
    const key = `win32-${arch}`;
    const files = {};
    const server = await serve(t, files);
    const asset = {
      url: server.url("sure-mail.exe"),
      sha256: sha,
      size: payload.length,
      build: "abc123",
    };
    Object.assign(files, {
      "sure-mail.exe": payload,
      "latest.json": JSON.stringify({ version: "1.2.3", assets: { [key]: asset } }),
      "bad.json": JSON.stringify({
        version: "1.2.3",
        assets: { [key]: { ...asset, sha256: "0".repeat(64) } },
      }),
    });

    for (const shell of ["powershell.exe", "pwsh"]) {
      const out = join(dir, `out-${shell}`);
      const installed = await runPs(
        script,
        ["-ManifestUrl", server.url("latest.json"), "-Dir", out, "-NoPath", "-NoVerifyRun"],
        shell,
      );
      if (installed.status === 127) continue;
      assert.equal(installed.status, 0, installed.stderr);
      const target = join(out, "sure-mail.exe");
      assert.ok(existsSync(target));
      const before = createHash("sha256").update(await readFile(target)).digest("hex");

      const bad = await runPs(
        script,
        ["-ManifestUrl", server.url("bad.json"), "-Dir", out, "-NoPath", "-NoVerifyRun"],
        shell,
      );
      assert.notEqual(bad.status, 0);
      assert.equal(createHash("sha256").update(await readFile(target)).digest("hex"), before);

      const removed = await runPs(script, ["-Uninstall", "-Dir", out, "-NoPath"], shell);
      assert.equal(removed.status, 0, removed.stderr);
      assert.equal(existsSync(target), false);
      assert.ok(existsSync(out), "uninstall must leave the directory");
    }

    const envOut = join(dir, "out-env");
    const envResult = await runPs(script, ["-NoVerifyRun"], "powershell.exe", {
      SURE_INSTALL_DIR: envOut,
      SURE_MANIFEST_URL: server.url("latest.json"),
      SURE_INSTALL_NO_PATH: "1",
    });
    assert.equal(envResult.status, 0, envResult.stderr);
    assert.ok(existsSync(join(envOut, "sure-mail.exe")));
  },
);

test("writeInstallers writes both files and marks install.sh executable", async (t) => {
  const dir = await workspace(t);
  const result = await writeInstallers({ ...options(), outDir: dir });
  assert.ok(existsSync(result.shPath));
  assert.ok(existsSync(result.ps1Path));
  if (process.platform !== "win32") {
    assert.equal((await stat(result.shPath)).mode & 0o111, 0o111);
  }
});

test("the CLI writes installers", async (t) => {
  const dir = await workspace(t);
  assert.equal(
    await runSureInstallerCli([
      "--app",
      "demo",
      "--repo",
      "acme/demo",
      "--out-dir",
      dir,
      "--windows-subdir",
      "Programs\\demo",
    ]),
    0,
  );
  assert.ok(existsSync(join(dir, "install.sh")));
  assert.ok(existsSync(join(dir, "install.ps1")));
});

test(
  "installs from pretty and minified manifests over a loopback server",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = await workspace(t);
    const script = join(dir, "install.sh");
    await writeFile(script, renderInstallSh(options()));
    const files = {};
    const server = await serve(t, files);
    const asset = assetFor(server.url("demo"));
    const pretty = JSON.stringify(
      { version: "1.2.3", assets: { "linux-x64": asset } },
      null,
      2,
    );
    const minified = `{"assets":{"linux-x64":${JSON.stringify({
      size: asset.size,
      url: asset.url,
      build: asset.build,
      sha256: asset.sha256,
    })}},"version":"1.2.3"}`;
    Object.assign(files, {
      demo: BINARY,
      "latest.json": pretty,
      "min.json": minified,
      "badhash.json": JSON.stringify({
        version: "1.2.3",
        assets: { "linux-x64": { ...asset, sha256: "0".repeat(64) } },
      }),
      "badsize.json": JSON.stringify({
        version: "1.2.3",
        assets: { "linux-x64": { ...asset, size: asset.size + 1 } },
      }),
      "foreign.json": JSON.stringify({
        version: "1.2.3",
        assets: { "linux-x64": { ...asset, url: "http://example.com/demo" } },
      }),
    });

    for (const manifest of ["latest.json", "min.json"]) {
      const out = join(dir, manifest === "latest.json" ? "out" : "out-min");
      const result = await runSh(script, ["--manifest-url", server.url(manifest), "--dir", out]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        execFileSync(join(out, "demo"), ["--version"], { encoding: "utf8" }).trim(),
        "1.2.3 (build abc123)",
      );
    }

    const goodOut = join(dir, "out");
    const goodHash = createHash("sha256").update(await readFile(join(goodOut, "demo"))).digest("hex");
    for (const [manifest, needle] of [
      ["badhash.json", "SHA-256"],
      ["badsize.json", "size mismatch"],
      ["foreign.json", "asset URL"],
    ]) {
      const result = await runSh(script, ["--manifest-url", server.url(manifest), "--dir", goodOut]);
      assert.notEqual(result.status, 0, `${manifest} should fail`);
      assert.match(result.stderr, new RegExp(needle));
      assert.equal(
        createHash("sha256").update(await readFile(join(goodOut, "demo"))).digest("hex"),
        goodHash,
        `${manifest} must preserve the previous binary`,
      );
    }

    const unsupported = await runSh(
      script,
      ["--manifest-url", server.url("latest.json"), "--dir", join(dir, "u")],
      { SURE_INSTALL_OS: "plan9" },
    );
    assert.notEqual(unsupported.status, 0);
    assert.match(unsupported.stderr, /unsupported OS/);

    const spaced = join(dir, "with space");
    const spacedResult = await runSh(script, [
      "--manifest-url",
      server.url("latest.json"),
      "--dir",
      spaced,
    ]);
    assert.equal(spacedResult.status, 0, spacedResult.stderr);
    assert.equal(
      execFileSync(join(spaced, "demo"), ["--version"], { encoding: "utf8" }).trim(),
      "1.2.3 (build abc123)",
    );

    const removed = await runSh(script, [
      "--manifest-url",
      server.url("latest.json"),
      "--dir",
      goodOut,
      "--uninstall",
    ]);
    assert.equal(removed.status, 0, removed.stderr);
    assert.equal(existsSync(join(goodOut, "demo")), false);
    assert.equal(existsSync(goodOut), true, "uninstall must leave the directory");
  },
);

test(
  "installs with a stripped PATH (no node, python3 or jq)",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = await workspace(t);
    const script = join(dir, "install.sh");
    await writeFile(script, renderInstallSh(options()));
    const files = {};
    const server = await serve(t, files);
    Object.assign(files, {
      demo: BINARY,
      "latest.json": JSON.stringify(
        { version: "1.2.3", assets: { "linux-x64": assetFor(server.url("demo")) } },
        null,
        2,
      ),
    });

    const bin = join(dir, "bin");
    await mkdir(bin, { recursive: true });
    const tools = [
      "sh",
      "uname",
      "mktemp",
      "mkdir",
      "cp",
      "mv",
      "rm",
      "chmod",
      "awk",
      "wc",
      "tr",
      "cat",
      "curl",
      "sha256sum",
    ];
    for (const tool of tools) {
      try {
        const resolved = execFileSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim();
        await symlink(resolved, join(bin, tool));
      } catch {
        // sha256sum is absent on macOS; the installer falls back to shasum.
      }
    }
    try {
      const shasum = execFileSync("sh", ["-c", "command -v shasum"], { encoding: "utf8" }).trim();
      await symlink(shasum, join(bin, "shasum"));
    } catch {
      // Linux has sha256sum instead.
    }

    const result = await runSh(
      script,
      ["--manifest-url", server.url("latest.json"), "--dir", join(dir, "out")],
      { PATH: bin },
      join(bin, "sh"),
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      execFileSync(join(dir, "out", "demo"), ["--version"], { encoding: "utf8" }).trim(),
      "1.2.3 (build abc123)",
    );
  },
);
