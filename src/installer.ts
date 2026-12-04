// SPDX-License-Identifier: MIT
// Generic release installers: render a dependency-free POSIX `install.sh` and
// a PowerShell 5.1/7+ `install.ps1` for an application that publishes a
// `latest.json` release manifest. No product name or URL is baked in here.

import { chmod, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { HelperError } from "./wasm-loader.js";

export interface InstallerOptions {
  /** Executable / product name (e.g. "sure-agent-term", "sure-mail"). */
  app: string;
  /** GitHub "owner/repo". */
  repo: string;
  /** Installed binary basename without .exe (defaults to `app`). */
  binaryName?: string;
  /** Default manifest URL (defaults to the repository's latest release). */
  manifestUrl?: string;
  /** Tag-specific manifest URL template containing `{tag}`. */
  tagManifestUrlTemplate?: string;
  /** Allowed HTTPS URL prefix for asset downloads with the default manifest. */
  allowedAssetUrlPrefix?: string;
  /** Default POSIX install dir expression (default `$HOME/.local/bin`). */
  defaultPosixDir?: string;
  /** Default Windows install dir relative to %LOCALAPPDATA%. */
  defaultWindowsSubdir?: string;
  /** CLI arguments used for the post-install smoke check. */
  verifyArgs?: string[];
}

export interface RenderedInstallers {
  readonly sh: string;
  readonly ps1: string;
}

interface ResolvedInstallerOptions {
  app: string;
  repo: string;
  binaryName: string;
  manifestUrl: string;
  tagManifestUrlTemplate: string;
  allowedAssetUrlPrefix: string;
  defaultPosixDir: string;
  defaultWindowsSubdir: string;
  verifyArgs: string[];
}

const APP_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BINARY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const POSIX_DIR_PATTERN = /^(?:\$HOME)?(?:\/[A-Za-z0-9._-]+)+$/;
const WINDOWS_SUBDIR_PATTERN = /^[A-Za-z0-9._-]+(?:\\[A-Za-z0-9._-]+)*$/;
const VERIFY_ARG_PATTERN = /^[A-Za-z0-9._:\/=-]+$/;
const URL_FORBIDDEN = /['"`$\\;|&<>]/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function invalid(message: string): never {
  throw new HelperError("E_INSTALLER_ARG", message);
}

function assertHttpsUrl(value: string, name: string, placeholder?: string): void {
  if (URL_FORBIDDEN.test(value) || CONTROL_CHARS.test(value) || /\s/.test(value)) {
    invalid(`${name} contains a forbidden character`);
  }
  const candidate = placeholder === undefined ? value : value.replace(placeholder, "v0.0.0");
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    invalid(`${name} is not a valid URL: '${value}'`);
  }
  if (url.protocol !== "https:") invalid(`${name} must start with https://`);
}

/** Validate every field before any template interpolation. */
export function validateInstallerOptions(options: InstallerOptions): void {
  if (!APP_PATTERN.test(options.app)) {
    invalid(`app must match ${APP_PATTERN}, got '${options.app}'`);
  }
  if (
    !REPO_PATTERN.test(options.repo) ||
    options.repo.split("/").some((part) => part === "." || part === "..")
  ) {
    invalid(`repo must be owner/repo, got '${options.repo}'`);
  }
  if (options.binaryName !== undefined && !BINARY_PATTERN.test(options.binaryName)) {
    invalid(`binaryName must match ${BINARY_PATTERN}, got '${options.binaryName}'`);
  }
  if (options.manifestUrl !== undefined) assertHttpsUrl(options.manifestUrl, "manifestUrl");
  if (options.tagManifestUrlTemplate !== undefined) {
    const template = options.tagManifestUrlTemplate;
    const parts = template.split("{tag}");
    if (parts.length !== 2 || template.includes("{") === false) {
      invalid(`tagManifestUrlTemplate must contain {tag} exactly once`);
    }
    if (parts.join("").includes("{")) {
      invalid(`tagManifestUrlTemplate must not contain other placeholders`);
    }
    assertHttpsUrl(template, "tagManifestUrlTemplate", "{tag}");
  }
  if (options.allowedAssetUrlPrefix !== undefined) {
    assertHttpsUrl(options.allowedAssetUrlPrefix, "allowedAssetUrlPrefix");
  }
  if (options.defaultPosixDir !== undefined) {
    const dir = options.defaultPosixDir;
    if (!POSIX_DIR_PATTERN.test(dir)) {
      invalid(`defaultPosixDir must be $HOME/... or an absolute /... path, got '${dir}'`);
    }
    const rest = dir.startsWith("$HOME") ? dir.slice("$HOME".length) : dir;
    if (rest.split("/").some((part) => part === "." || part === "..")) {
      invalid(`defaultPosixDir must not contain . or .. segments`);
    }
  }
  if (options.defaultWindowsSubdir !== undefined) {
    const subdir = options.defaultWindowsSubdir;
    if (!WINDOWS_SUBDIR_PATTERN.test(subdir)) {
      invalid(`defaultWindowsSubdir must be a relative path, got '${subdir}'`);
    }
    if (subdir.split("\\").some((part) => part === "." || part === "..")) {
      invalid(`defaultWindowsSubdir must not contain . or .. segments`);
    }
  }
  if (options.verifyArgs !== undefined) {
    for (const arg of options.verifyArgs) {
      if (!VERIFY_ARG_PATTERN.test(arg)) {
        invalid(`verifyArgs contains an unsafe argument: '${arg}'`);
      }
    }
  }
}

function resolveOptions(options: InstallerOptions): ResolvedInstallerOptions {
  validateInstallerOptions(options);
  const repo = options.repo;
  return {
    app: options.app,
    repo,
    binaryName: options.binaryName ?? options.app,
    manifestUrl:
      options.manifestUrl ?? `https://github.com/${repo}/releases/latest/download/latest.json`,
    tagManifestUrlTemplate:
      options.tagManifestUrlTemplate ??
      `https://github.com/${repo}/releases/download/{tag}/latest.json`,
    allowedAssetUrlPrefix:
      options.allowedAssetUrlPrefix ?? `https://github.com/${repo}/releases/download/`,
    defaultPosixDir: options.defaultPosixDir ?? "$HOME/.local/bin",
    defaultWindowsSubdir: options.defaultWindowsSubdir ?? `${options.app}\\bin`,
    verifyArgs: options.verifyArgs ?? ["--version"],
  };
}

const SH_TEMPLATE = String.raw`#!/bin/sh
# SPDX-License-Identifier: MIT
# Generated installer for @@APP@@. Downloads the release asset for this host.
set -eu

_si_app='@@APP@@'
_si_bin='@@BIN@@'
_si_manifest_url='@@MANIFEST_URL@@'
_si_tag_manifest_url='@@TAG_TEMPLATE@@'
_si_allowed_prefix='@@ALLOWED_PREFIX@@'
_si_default_dir=@@POSIX_DIR@@
_si_verify_args='@@VERIFY_ARGS@@'
_si_verify=@@VERIFY_DEFAULT@@

_si_usage() {
  cat <<'EOF'
Usage: install.sh [options]

Options:
  --dir <path>          install directory
  --version <tag>       install a specific release tag
  --manifest-url <url>  override the release manifest
  --no-verify-run       skip the post-install --version check
  --uninstall           remove the installed binary
  --help, -h            show this help
EOF
}

_si_die() {
  printf '%s\n' "$1" >&2
  exit 1
}

_si_cleanup() {
  if [ -n "$<LB>_si_tmp:-<RB>" ]; then rm -rf "$_si_tmp"; fi
  if [ -n "$<LB>_si_staged:-<RB>" ]; then rm -f "$_si_staged"; fi
}

_si_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$1" | awk '{print $NF}'
  else
    _si_die "no SHA-256 tool found (need sha256sum, shasum or openssl)"
  fi
}

_si_download() {
  _si_url=$1
  _si_out=$2
  if command -v curl >/dev/null 2>&1; then
    if [ "$_si_loopback" = 1 ]; then
      curl -fsSL --connect-timeout 15 --retry 2 --output "$_si_out" "$_si_url"
    else
      curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 --connect-timeout 15 --retry 2 --output "$_si_out" "$_si_url"
    fi
    return 0
  fi
  if command -v wget >/dev/null 2>&1; then
    if [ "$_si_loopback" = 1 ]; then
      wget -q -O "$_si_out" "$_si_url"
    else
      wget -q -O "$_si_out" --https-only --secure-protocol=TLSv1_2 --timeout=30 --tries=2 "$_si_url"
    fi
    return 0
  fi
  _si_die "need curl or wget"
}

_si_parse_manifest() {
  _si_file=$1
  _si_key=$2
  awk '
  {
    s = $0
    n = length(s)
    i = 1
    while (i <= n) {
      c = substr(s, i, 1)
      if (c == "\"") {
        i++
        str = ""
        while (i <= n) {
          c = substr(s, i, 1)
          if (c == "\\") {
            i++
            e = substr(s, i, 1)
            if (e == "n") str = str "\n"
            else if (e == "t") str = str "\t"
            else if (e == "r") str = str "\r"
            else str = str e
            i++
          } else if (c == "\"") {
            i++
            break
          } else {
            str = str c
            i++
          }
        }
        print "S\t" str
      } else if (c == "{" || c == "}" || c == "[" || c == "]" || c == ":" || c == ",") {
        print c
        i++
      } else if (c == " " || c == "\t" || c == "\r" || c == "\n") {
        i++
      } else {
        j = i
        while (j <= n) {
          c = substr(s, j, 1)
          if (c == " " || c == "\t" || c == "\r" || c == "\n" || c == "," || c == "}" || c == "]" || c == ":") break
          j++
        }
        print "V\t" substr(s, i, j - i)
        i = j
      }
    }
  }
  ' "$_si_file" | awk -v target="$_si_key" '
  {
    n++
    t[n] = $1
    v[n] = substr($0, 3)
  }
  END {
    depth = 0
    in_assets = 0
    in_target = 0
    target_depth = 0
    assets_depth = 0
    version = ""
    url = ""
    sha = ""
    size = ""
    available = ""
    key = ""
    key_depth = 0
    for (i = 1; i <= n; i++) {
      tok = t[i]
      val = v[i]
      if (tok == "{" || tok == "[") {
        depth++
        if (!in_assets && key_depth == 1 && key == "assets" && tok == "{") {
          in_assets = 1
          assets_depth = depth
        }
        if (in_assets && key_depth == 2 && key == target && tok == "{") {
          in_target = 1
          target_depth = depth
        }
        continue
      }
      if (tok == "}" || tok == "]") {
        depth--
        if (in_target && depth < target_depth) in_target = 0
        if (in_assets && depth < assets_depth) in_assets = 0
        continue
      }
      if (tok == ":" || tok == ",") continue
      if (tok == "S" || tok == "V") {
        if (i < n && t[i + 1] == ":") {
          key = val
          key_depth = depth
          if (in_assets && depth == 2 && key != "") {
            if (available == "") available = key
            else available = available ", " key
          }
        } else {
          if (key_depth == 1 && key == "version" && depth == 1) version = val
          if (in_target && key_depth == target_depth) {
            if (key == "url") url = val
            else if (key == "sha256") sha = val
            else if (key == "size") size = val
          }
        }
      }
    }
    print "version=" version
    print "available=" available
    print "url=" url
    print "sha256=" sha
    print "size=" size
  }
  ' > "$_si_tmp/fields"
}

main() {
  _si_dir=$<LB>SURE_INSTALL_DIR:-$_si_default_dir<RB>
  _si_version=$<LB>SURE_INSTALL_VERSION:-<RB>
  _si_manifest=$_si_manifest_url
  _si_manifest_is_default=1
  _si_uninstall=0
  if [ -n "$<LB>SURE_MANIFEST_URL:-<RB>" ]; then
    _si_manifest=$SURE_MANIFEST_URL
    _si_manifest_is_default=0
  fi

  while [ $# -gt 0 ]; do
    case "$1" in
      --dir)
        if [ $# -lt 2 ]; then _si_die "--dir needs a path"; fi
        _si_dir=$2
        shift 2
        ;;
      --version)
        if [ $# -lt 2 ]; then _si_die "--version needs a tag"; fi
        _si_version=$2
        shift 2
        ;;
      --manifest-url)
        if [ $# -lt 2 ]; then _si_die "--manifest-url needs a URL"; fi
        _si_manifest=$2
        _si_manifest_is_default=0
        shift 2
        ;;
      --no-verify-run)
        _si_verify=0
        shift
        ;;
      --uninstall)
        _si_uninstall=1
        shift
        ;;
      --help|-h)
        _si_usage
        exit 0
        ;;
      *)
        printf 'unknown option: %s\n' "$1" >&2
        _si_usage >&2
        exit 2
        ;;
    esac
  done

  if [ -n "$_si_version" ]; then
    case "$_si_version" in
      *[!A-Za-z0-9._+-]*|.*|-*|*..*) _si_die "invalid version tag: $_si_version" ;;
    esac
    if [ "$_si_manifest_is_default" = 1 ]; then
      _si_prefix=$<LB>_si_tag_manifest_url%%\{tag\}*<RB>
      _si_suffix=$<LB>_si_tag_manifest_url#*\{tag\}<RB>
      _si_manifest="$_si_prefix$_si_version$_si_suffix"
    fi
  fi

  _si_loopback=0
  case "$_si_manifest" in
    http://127.0.0.1:*|http://localhost:*)
      _si_loopback=1
      ;;
    https://*)
      ;;
    *)
      _si_die "manifest URL must start with https:// (or a loopback http:// URL)"
      ;;
  esac
  case "$_si_manifest" in
    *[[:space:]]*) _si_die "manifest URL contains whitespace" ;;
  esac

  _si_os=$<LB>SURE_INSTALL_OS:-$(uname -s)<RB>
  case "$_si_os" in
    Linux|linux) _si_os=linux ;;
    Darwin|darwin) _si_os=darwin ;;
    *) _si_die "unsupported OS: $_si_os" ;;
  esac
  _si_arch=$<LB>SURE_INSTALL_ARCH:-$(uname -m)<RB>
  case "$_si_arch" in
    x86_64|amd64|x64) _si_arch=x64 ;;
    aarch64|arm64) _si_arch=arm64 ;;
    *) _si_die "unsupported architecture: $_si_arch" ;;
  esac
  _si_key="$_si_os-$_si_arch"

  if [ -z "$_si_dir" ]; then _si_die "install directory is empty"; fi

  if [ "$_si_uninstall" = 1 ]; then
    if [ -f "$_si_dir/$_si_bin" ]; then
      rm -f "$_si_dir/$_si_bin" || _si_die "could not remove $_si_dir/$_si_bin"
      printf 'removed %s\n' "$_si_dir/$_si_bin"
    else
      printf '%s is not installed in %s\n' "$_si_bin" "$_si_dir"
    fi
    return 0
  fi

  if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1 && ! command -v openssl >/dev/null 2>&1; then
    _si_die "no SHA-256 tool found (need sha256sum, shasum or openssl)"
  fi

  _si_tmp=$(mktemp -d "$<LB>TMPDIR:-/tmp<RB>/sure-install.XXXXXX")
  _si_staged=
  trap _si_cleanup EXIT
  trap '_si_cleanup; exit 130' HUP INT TERM

  _si_download "$_si_manifest" "$_si_tmp/latest.json"
  _si_parse_manifest "$_si_tmp/latest.json" "$_si_key"

  _si_mf_version=
  _si_mf_avail=
  _si_mf_url=
  _si_mf_sha=
  _si_mf_size=
  while IFS='=' read -r _si_k _si_v; do
    case "$_si_k" in
      version) _si_mf_version=$_si_v ;;
      available) _si_mf_avail=$_si_v ;;
      url) _si_mf_url=$_si_v ;;
      sha256) _si_mf_sha=$_si_v ;;
      size) _si_mf_size=$_si_v ;;
    esac
  done < "$_si_tmp/fields"

  if [ -z "$_si_mf_url" ] || [ -z "$_si_mf_sha" ]; then
    _si_die "no asset for $_si_key; available: $<LB>_si_mf_avail:-none<RB>"
  fi
  case "$_si_mf_sha" in
    *[!0-9a-fA-F]*|'') _si_die "manifest sha256 is invalid" ;;
  esac
  if [ "$<LB>#_si_mf_sha<RB>" -ne 64 ]; then _si_die "manifest sha256 is not 64 hex characters"; fi
  if [ -n "$_si_mf_size" ]; then
    case "$_si_mf_size" in
      *[!0-9]*) _si_die "manifest size is invalid" ;;
    esac
    if [ "$_si_mf_size" -le 0 ]; then _si_die "manifest size must be positive"; fi
  fi

  case "$_si_mf_url" in
    *[[:space:]]*) _si_die "asset URL contains whitespace" ;;
  esac
  if [ "$_si_loopback" = 1 ]; then
    case "$_si_mf_url" in
      https://*|http://127.0.0.1:*|http://localhost:*) ;;
      *) _si_die "asset URL must be https:// or loopback http://" ;;
    esac
  else
    case "$_si_mf_url" in
      https://*) ;;
      *) _si_die "asset URL must start with https://" ;;
    esac
    if [ "$_si_manifest_is_default" = 1 ]; then
      case "$_si_mf_url" in
        "$_si_allowed_prefix"*) ;;
        *) _si_die "asset URL is outside the allowed release prefix" ;;
      esac
    fi
  fi

  printf 'Installing %s %s (%s)\n' "$_si_app" "$_si_mf_version" "$_si_key"
  _si_download "$_si_mf_url" "$_si_tmp/$_si_bin"

  if [ -n "$_si_mf_size" ]; then
    _si_actual=$(wc -c < "$_si_tmp/$_si_bin" | tr -d ' ')
    if [ "$_si_actual" != "$_si_mf_size" ]; then
      _si_die "size mismatch: expected $_si_mf_size, got $_si_actual"
    fi
  fi

  _si_hash=$(_si_sha256 "$_si_tmp/$_si_bin" | tr 'A-F' 'a-f')
  if [ "$_si_hash" != "$_si_mf_sha" ]; then
    _si_die "SHA-256 mismatch for downloaded $_si_bin"
  fi

  mkdir -p "$_si_dir" || _si_die "could not create $_si_dir"
  _si_staged="$_si_dir/.$_si_bin.tmp.$$"
  cp "$_si_tmp/$_si_bin" "$_si_staged" || _si_die "could not stage $_si_bin"
  chmod 0755 "$_si_staged" || _si_die "could not chmod $_si_staged"
  _si_staged_hash=$(_si_sha256 "$_si_staged" | tr 'A-F' 'a-f')
  if [ "$_si_staged_hash" != "$_si_mf_sha" ]; then
    _si_die "staged copy failed verification"
  fi
  mv -f "$_si_staged" "$_si_dir/$_si_bin" || _si_die "could not replace $_si_dir/$_si_bin"
  _si_staged=
  _si_installed_hash=$(_si_sha256 "$_si_dir/$_si_bin" | tr 'A-F' 'a-f')
  if [ "$_si_installed_hash" != "$_si_mf_sha" ]; then
    _si_die "installed file failed verification"
  fi

  if [ "$_si_verify" = 1 ]; then
    if ! "$_si_dir/$_si_bin" $_si_verify_args; then
      _si_die "installed binary failed its verification run"
    fi
  fi

  case ":$PATH:" in
    *":$_si_dir:"*) ;;
    *) printf 'Add it to PATH: export PATH="%s:$PATH"\n' "$_si_dir" ;;
  esac
}

main "$@"
`;

const PS_TEMPLATE = String.raw`# SPDX-License-Identifier: MIT
# Generated installer for @@APP@@.
[CmdletBinding()]
param(
  [string]$Dir = $env:SURE_INSTALL_DIR,
  [string]$Version = $env:SURE_INSTALL_VERSION,
  [string]$ManifestUrl = $env:SURE_MANIFEST_URL,
  [switch]$NoPath,
  [switch]$NoVerifyRun,
  [switch]$Uninstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {}

$sureApp = '@@APP@@'
$sureBin = '@@BIN@@'
$sureDefaultManifest = '@@MANIFEST_URL@@'
$sureTagTemplate = '@@TAG_TEMPLATE@@'
$sureAllowedPrefix = '@@ALLOWED_PREFIX@@'
$sureDefaultSubdir = '@@WINDOWS_SUBDIR@@'
$sureVerifyArgs = @@VERIFY_ARGS_PS@@
$sureVerifyDefault = @@VERIFY_DEFAULT_PS@@

function Get-SureSha256 {
  param([string]$Path)
  $stream = [IO.File]::OpenRead($Path)
  try {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
      return ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '').ToLowerInvariant()
    } finally {
      $sha.Dispose()
    }
  } finally {
    $stream.Dispose()
  }
}

function Remove-SurePathEntry {
  param([string]$InstallDir)
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if ([string]::IsNullOrWhiteSpace($userPath)) { return }
  $parts = @($userPath -split ';' | Where-Object { $_ -ne '' })
  $keep = @()
  $changed = $false
  foreach ($part in $parts) {
    if ($part.TrimEnd('\') -ieq $InstallDir.TrimEnd('\')) { $changed = $true }
    else { $keep += $part }
  }
  if ($changed) {
    [Environment]::SetEnvironmentVariable('Path', ($keep -join ';'), 'User')
  }
}

function Invoke-SureInstall {
  if ($env:SURE_INSTALL_NO_PATH -eq '1') { $NoPath = $true }
  if ($env:SURE_INSTALL_UNINSTALL -eq '1') { $Uninstall = $true }

  $manifest = $ManifestUrl
  $isDefaultManifest = [string]::IsNullOrWhiteSpace($manifest)
  if ($isDefaultManifest) { $manifest = $sureDefaultManifest }

  $tag = $Version
  if (-not [string]::IsNullOrWhiteSpace($tag)) {
    if ($tag -notmatch '^[A-Za-z0-9._+-]+$' -or $tag.StartsWith('-') -or $tag.Contains('..')) {
      throw "invalid version tag: $tag"
    }
    if ($isDefaultManifest) { $manifest = $sureTagTemplate.Replace('{tag}', $tag) }
  }

  $isLoopback = $manifest -match '^http://(127\.0\.0\.1|localhost):'
  if (-not ($manifest.StartsWith('https://') -or $isLoopback)) {
    throw "manifest URL must start with https:// (or a loopback http:// URL)"
  }
  if ($manifest -match '\s') { throw "manifest URL contains whitespace" }

  $installDir = $Dir
  if ([string]::IsNullOrWhiteSpace($installDir)) {
    $installDir = Join-Path $env:LOCALAPPDATA $sureDefaultSubdir
  }
  if ([string]::IsNullOrWhiteSpace($installDir)) { throw "install directory is empty" }
  $installDir = [IO.Path]::GetFullPath($installDir)
  $target = Join-Path $installDir ($sureBin + '.exe')
  $old = $target + '.old'
  $stage = $target + '.new'

  if ($Uninstall) {
    if (Test-Path -LiteralPath $target) {
      try {
        Remove-Item -LiteralPath $target -Force
      } catch {
        Move-Item -LiteralPath $target -Destination $old -Force
        Write-Warning "$target is running; renamed to $old and will be removed next time."
      }
    }
    if (Test-Path -LiteralPath $old) {
      Remove-Item -LiteralPath $old -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $installDir) {
      $remaining = @(Get-ChildItem -LiteralPath $installDir -Filter '*.exe' -ErrorAction SilentlyContinue |
        Where-Object { -not $_.PSIsContainer })
      if ($remaining.Count -eq 0) { Remove-SurePathEntry -InstallDir $installDir }
    }
    Write-Output "removed $target"
    return
  }

  $arch = $null
  try {
    $arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
  } catch {
    $arch = $env:PROCESSOR_ARCHITECTURE
  }
  if ([string]::IsNullOrWhiteSpace($arch)) { throw "could not detect the processor architecture" }
  switch ($arch.ToUpperInvariant()) {
    'X64' { $arch = 'x64' }
    'AMD64' { $arch = 'x64' }
    'ARM64' { $arch = 'arm64' }
    default { throw "unsupported architecture: $arch" }
  }
  $key = 'win32-' + $arch

  $oldProgress = $ProgressPreference
  $ProgressPreference = 'SilentlyContinue'
  try {
    if ($PSVersionTable.PSVersion.Major -lt 6) {
      $data = Invoke-RestMethod -Uri $manifest -UseBasicParsing
    } else {
      $data = Invoke-RestMethod -Uri $manifest
    }
  } finally {
    $ProgressPreference = $oldProgress
  }

  $assetsProperty = $data.PSObject.Properties['assets']
  if ($null -eq $assetsProperty) { throw "manifest has no assets" }
  $assets = $assetsProperty.Value
  $entry = $assets.PSObject.Properties[$key]
  if ($null -eq $entry) {
    $available = @($assets.PSObject.Properties.Name) -join ', '
    throw "no asset for $key; available: $available"
  }
  $asset = $entry.Value
  $urlProperty = $asset.PSObject.Properties['url']
  $shaProperty = $asset.PSObject.Properties['sha256']
  if ($null -eq $urlProperty -or $null -eq $shaProperty) {
    throw "manifest asset is missing url or sha256"
  }
  $assetUrl = [string]$urlProperty.Value
  $expectedSha = ([string]$shaProperty.Value).ToLowerInvariant()
  $sizeProperty = $asset.PSObject.Properties['size']
  $expectedSize = if ($null -ne $sizeProperty) { $sizeProperty.Value } else { $null }

  if ($expectedSha -notmatch '^[0-9a-f]{64}$') { throw "manifest sha256 is invalid" }
  if ($null -ne $expectedSize -and [int64]$expectedSize -le 0) {
    throw "manifest size must be positive"
  }
  if ($assetUrl -match '\s') { throw "asset URL contains whitespace" }
  $assetLoopback = $assetUrl -match '^http://(127\.0\.0\.1|localhost):'
  if (-not ($assetUrl.StartsWith('https://') -or ($isLoopback -and $assetLoopback))) {
    throw "asset URL must be https:// (or loopback http:// in test mode)"
  }
  if ($isDefaultManifest -and -not $assetUrl.StartsWith($sureAllowedPrefix)) {
    throw "asset URL is outside the allowed release prefix"
  }

  $tmp = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  $dl = Join-Path $tmp ($sureBin + '.exe')
  try {
    $oldProgress = $ProgressPreference
    $ProgressPreference = 'SilentlyContinue'
    try {
      if ($PSVersionTable.PSVersion.Major -lt 6) {
        Invoke-WebRequest -Uri $assetUrl -OutFile $dl -UseBasicParsing
      } else {
        Invoke-WebRequest -Uri $assetUrl -OutFile $dl
      }
    } finally {
      $ProgressPreference = $oldProgress
    }

    if ($null -ne $expectedSize -and (Get-Item -LiteralPath $dl).Length -ne [int64]$expectedSize) {
      throw "size mismatch for downloaded $sureBin.exe"
    }
    $actualSha = Get-SureSha256 -Path $dl
    if ($actualSha -ne $expectedSha) { throw "SHA-256 mismatch for downloaded $sureBin.exe" }

    New-Item -ItemType Directory -Path $installDir -Force | Out-Null
    Copy-Item -LiteralPath $dl -Destination $stage -Force
    $hadOld = $false
    try {
      if (Test-Path -LiteralPath $target) {
        Move-Item -LiteralPath $target -Destination $old -Force
        $hadOld = $true
      }
      Move-Item -LiteralPath $stage -Destination $target -Force
    } catch {
      if ($hadOld) { Move-Item -LiteralPath $old -Destination $target -Force }
      Remove-Item -LiteralPath $stage -Force -ErrorAction SilentlyContinue
      throw
    }

    $installedSha = Get-SureSha256 -Path $target
    if ($installedSha -ne $expectedSha) {
      if ($hadOld) { Move-Item -LiteralPath $old -Destination $target -Force }
      throw "installed file failed verification"
    }
    if ($hadOld) {
      try { Remove-Item -LiteralPath $old -Force }
      catch { Write-Warning "previous build kept as $old; it will be removed on the next install." }
    }

    if (-not $NoPath) {
      $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
      $parts = @()
      if (-not [string]::IsNullOrWhiteSpace($userPath)) {
        $parts = @($userPath -split ';' | Where-Object { $_ -ne '' })
      }
      $present = $false
      foreach ($part in $parts) {
        if ($part.TrimEnd('\') -ieq $installDir.TrimEnd('\')) { $present = $true }
      }
      if (-not $present) {
        $parts += $installDir
        [Environment]::SetEnvironmentVariable('Path', ($parts -join ';'), 'User')
      }
      $env:Path = $installDir + ';' + $env:Path
    }

    if ($sureVerifyDefault -and -not $NoVerifyRun) {
      $LASTEXITCODE = 0
      & $target @sureVerifyArgs
      if ($LASTEXITCODE -ne 0) { throw "installed binary failed its verification run" }
    }

    Write-Output "installed $target"
  } finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }
}

Invoke-SureInstall
`;

function fill(template: string, values: Record<string, string>): string {
  let out = template;
  for (const [key, value] of Object.entries(values)) {
    out = out.split(`@@${key}@@`).join(value);
  }
  if (out.includes("@@")) {
    throw new HelperError("E_INSTALLER_ARG", "unfilled template placeholder");
  }
  return out.replaceAll("<LB>", "{").replaceAll("<RB>", "}");
}

function posixDirLiteral(dir: string): string {
  return `"${dir}"`;
}

function psArgsLiteral(args: string[]): string {
  return `@(${args.map((arg) => `'${arg}'`).join(", ")})`;
}

/** Render the POSIX `install.sh` body. */
export function renderInstallSh(options: InstallerOptions): string {
  const o = resolveOptions(options);
  return fill(SH_TEMPLATE, {
    APP: o.app,
    BIN: o.binaryName,
    MANIFEST_URL: o.manifestUrl,
    TAG_TEMPLATE: o.tagManifestUrlTemplate,
    ALLOWED_PREFIX: o.allowedAssetUrlPrefix,
    POSIX_DIR: posixDirLiteral(o.defaultPosixDir),
    VERIFY_ARGS: o.verifyArgs.join(" "),
    VERIFY_DEFAULT: o.verifyArgs.length > 0 ? "1" : "0",
  });
}

/** Render the PowerShell `install.ps1` body. */
export function renderInstallPs1(options: InstallerOptions): string {
  const o = resolveOptions(options);
  return fill(PS_TEMPLATE, {
    APP: o.app,
    BIN: o.binaryName,
    MANIFEST_URL: o.manifestUrl,
    TAG_TEMPLATE: o.tagManifestUrlTemplate,
    ALLOWED_PREFIX: o.allowedAssetUrlPrefix,
    WINDOWS_SUBDIR: o.defaultWindowsSubdir,
    VERIFY_ARGS_PS: psArgsLiteral(o.verifyArgs),
    VERIFY_DEFAULT_PS: o.verifyArgs.length > 0 ? "$true" : "$false",
  });
}

export function renderInstallers(options: InstallerOptions): RenderedInstallers {
  validateInstallerOptions(options);
  return { sh: renderInstallSh(options), ps1: renderInstallPs1(options) };
}

/** Write both installers into `outDir` (created if needed). */
export async function writeInstallers(
  options: InstallerOptions & { outDir: string },
): Promise<{ readonly shPath: string; readonly ps1Path: string }> {
  const { outDir, ...installer } = options;
  const rendered = renderInstallers(installer);
  const dir = resolve(outDir);
  await mkdir(dir, { recursive: true });
  const shPath = resolve(dir, "install.sh");
  const ps1Path = resolve(dir, "install.ps1");
  await writeFile(shPath, rendered.sh, { mode: 0o755 });
  await writeFile(ps1Path, rendered.ps1);
  await chmod(shPath, 0o755);
  return { shPath, ps1Path };
}

const USAGE = `usage: sure-installer --app <name> --repo <owner/repo> [--out-dir <dir>]
       [--binary-name <name>] [--manifest-url <url>]
       [--tag-manifest-url <template>] [--asset-prefix <url>]
       [--posix-dir <path>] [--windows-subdir <path>]
       [--verify-arg <arg>]...`;

function take(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined) invalid(`${flag} needs a value`);
  return value;
}

/** CLI entry point. Returns an exit code; never calls process.exit. */
export async function runSureInstallerCli(
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const options: InstallerOptions & { outDir?: string } = {
    app: "",
    repo: "",
    outDir: "dist",
  };
  const verifyArgs: string[] = [];
  try {
    for (let index = 0; index < argv.length; index += 1) {
      const flag = argv[index];
      switch (flag) {
        case "--app":
          options.app = take(argv, index, flag);
          index += 1;
          break;
        case "--repo":
          options.repo = take(argv, index, flag);
          index += 1;
          break;
        case "--out-dir":
          options.outDir = take(argv, index, flag);
          index += 1;
          break;
        case "--binary-name":
          options.binaryName = take(argv, index, flag);
          index += 1;
          break;
        case "--manifest-url":
          options.manifestUrl = take(argv, index, flag);
          index += 1;
          break;
        case "--tag-manifest-url":
          options.tagManifestUrlTemplate = take(argv, index, flag);
          index += 1;
          break;
        case "--asset-prefix":
          options.allowedAssetUrlPrefix = take(argv, index, flag);
          index += 1;
          break;
        case "--posix-dir":
          options.defaultPosixDir = take(argv, index, flag);
          index += 1;
          break;
        case "--windows-subdir":
          options.defaultWindowsSubdir = take(argv, index, flag);
          index += 1;
          break;
        case "--verify-arg":
          verifyArgs.push(take(argv, index, flag));
          index += 1;
          break;
        default:
          invalid(`unknown argument '${flag}'`);
      }
    }
    if (options.app === "" || options.repo === "") {
      invalid("need --app and --repo (or --help)");
    }
    if (verifyArgs.length > 0) options.verifyArgs = verifyArgs;
    const result = await writeInstallers(options as InstallerOptions & { outDir: string });
    console.log(`wrote ${result.shPath}`);
    console.log(`wrote ${result.ps1Path}`);
    return 0;
  } catch (error) {
    const code = error instanceof HelperError ? error.code : "E_INSTALLER_ARG";
    console.error(`${code}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
