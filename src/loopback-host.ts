// SPDX-License-Identifier: MIT
// Loopback host: a static UI server with cross-origin isolation plus a
// WebSocket relay on a second loopback port. No product endpoints live here;
// callers supply onHttp / onWsUpgrade / onWsMessage.

import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, posix, resolve, sep } from "node:path";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";

const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024;
/** Slack above maxFrameBytes so an oversized frame reaches our handler first. */
const FRAME_SLACK_BYTES = 64 * 1024;

const MEDIA_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".ico": "image/x-icon",
};

export interface LoopbackHostOptions {
  /** Used in logs and in the browser-open failure message. */
  appName: string;
  /** Directory served as the UI. Missing is a warning, not a failure. */
  uiDir: string;
  /** UI port when `port` is not supplied. */
  defaultUiPort?: number;
  /** Relay port when `relayPort` is not supplied. */
  defaultRelayPort?: number;
  /** Bind address. Defaults to loopback; overriding it exposes the host. */
  host?: string;
  port?: number;
  /**
   * Relay port. Pass `false` for single-port mode: no second server is
   * started, WebSocket upgrades are handled on the UI server, and the handle
   * reports `relayPort === uiPort` plus `relayUrl = ws://<host>:<uiPort>/`.
   */
  relayPort?: number | false;
  noOpen?: boolean;
  /** Return true when the request is fully handled. */
  onHttp?: (req: IncomingMessage, res: ServerResponse) => boolean | void | Promise<boolean | void>;
  /** Accept with `{ context }`, or reject with `{ reject: true, ... }` or false. */
  onWsUpgrade?: (
    req: IncomingMessage,
  ) => { context?: unknown } | { reject: true; status?: number; reason?: string } | boolean | void | Promise<unknown>;
  onWsMessage?: (info: WsMessageInfo) => void | Promise<void>;
  /**
   * Called once when an accepted WebSocket closes, including after
   * `terminate()`. `reason` is decoded UTF-8 (empty when absent). Errors are
   * logged and never crash the server.
   */
  onWsClose?: (info: WsCloseInfo) => void | Promise<void>;
  maxFrameBytes?: number;
  openBrowser?: boolean;
  log?: (message: string) => void;
}

export interface WsMessageInfo {
  /** Parsed JSON for text frames (string when not JSON); Buffer for binary. */
  data: unknown;
  isBinary: boolean;
  /** Whatever onWsUpgrade returned in `{ context }`. */
  context: unknown;
  req: IncomingMessage;
  /** Buffer/Uint8Array/ArrayBuffer -> binary frame; string -> text; else JSON. */
  send: (payload: unknown) => void;
}

export interface WsCloseInfo {
  /** Whatever onWsUpgrade returned in `{ context }`. */
  context: unknown;
  req: IncomingMessage;
  code: number;
  /** Close reason decoded as UTF-8; empty when the client sent none. */
  reason: string;
}

export interface LoopbackHostHandle {
  uiPort: number;
  /** Relay port; equal to `uiPort` in single-port (`relayPort: false`) mode. */
  relayPort: number;
  uiUrl: string;
  /** Relay WebSocket URL; on the UI port in single-port mode. */
  relayUrl: string;
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * True when `file` is `root` itself or lives below it on the given separator.
 * `separator` defaults to the platform separator; pass `"/"` or `"\\"`
 * explicitly when checking paths that came from another platform.
 */
export function isPathWithin(root: string, file: string, separator: string = sep): boolean {
  return file === root || file.startsWith(`${root}${separator}`);
}

function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      const address = server.address();
      if (typeof address === "object" && address !== null) resolvePort(address.port);
      else reject(new Error("server did not bind a TCP port"));
    });
  });
}

function closeServer(server: Server | null): Promise<void> {
  if (!server || !server.listening) return Promise.resolve();
  return new Promise((done) => server.close(() => done()));
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  const body = `${reason}\n`;
  const label =
    status === 400
      ? "Bad Request"
      : status === 401
        ? "Unauthorized"
        : status === 403
          ? "Forbidden"
          : status === 404
            ? "Not Found"
            : "Internal Server Error";
  socket.write(
    `HTTP/1.1 ${status} ${label}\r\n` +
      "Content-Type: text/plain; charset=utf-8\r\n" +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      "Connection: close\r\n\r\n" +
      body,
  );
  socket.destroy();
}

function openBrowser(url: string): void {
  const platform = process.platform;
  const command = platform === "darwin" ? "open" : platform === "win32" ? "cmd" : "xdg-open";
  const args = platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {
      // Opening a browser is a courtesy; failing to is not fatal.
    });
    child.unref();
  } catch {
    // Same: never fail startup because a desktop opener is absent.
  }
}

function frameBytes(raw: Buffer | ArrayBuffer | Buffer[]): number {
  if (Array.isArray(raw)) return raw.reduce((total, part) => total + part.length, 0);
  return raw.byteLength;
}

function bufferOf(raw: Buffer | ArrayBuffer | Buffer[]): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return Buffer.from(raw);
}

/**
 * Start the UI and relay servers. Resolves only after both are listening.
 *
 * Binding is loopback by default. If `host` is overridden to a non-loopback
 * address, the caller must add authentication and firewall policy; this helper
 * has none.
 */
export async function createLoopbackHost(options: LoopbackHostOptions): Promise<LoopbackHostHandle> {
  const host = options.host ?? "127.0.0.1";
  const uiDir = resolve(options.uiDir);
  const requestedUiPort = options.port ?? options.defaultUiPort ?? 8788;
  const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  const log = options.log ?? ((message: string): void => console.warn(message));

  let uiDirOk = true;
  try {
    uiDirOk = (await stat(uiDir)).isDirectory();
  } catch {
    uiDirOk = false;
  }
  if (!uiDirOk) {
    log(`${options.appName}: UI directory not found at ${uiDir}; starting the relay anyway`);
  }

  const uiServer = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${host}`);
      let pathname: string;
      try {
        pathname = decodeURIComponent(url.pathname);
      } catch {
        res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
        res.end("bad path");
        return;
      }

      if (options.onHttp) {
        try {
          if ((await options.onHttp(req, res)) === true) return;
        } catch (error) {
          log(`${options.appName}: onHttp failed: ${String(error)}`);
          if (!res.headersSent) {
            res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
            res.end("internal error");
          }
          return;
        }
      }

      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { "content-type": "text/plain; charset=utf-8", allow: "GET, HEAD" });
        res.end("method not allowed");
        return;
      }

      // Reject a raw `..` segment before normalize: normalize("/../x") is
      // "/x", which would silently accept a traversal attempt.
      if (
        pathname.includes("\0") ||
        pathname.includes("\\") ||
        pathname.split("/").includes("..")
      ) {
        res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
        res.end("bad path");
        return;
      }
      const normalized = posix.normalize(pathname);
      const relative = normalized === "/" ? "index.html" : normalized.replace(/^\/+/, "");
      const file = resolve(join(uiDir, relative));
      if (!isPathWithin(uiDir, file)) {
        res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
        res.end("bad path");
        return;
      }

      let body: Buffer;
      try {
        body = await readFile(file);
      } catch {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
        res.end("not found");
        return;
      }

      res.writeHead(200, {
        "content-type": MEDIA_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
        // Cross-origin isolation: required for OPFS sync handles and SAB.
        "cross-origin-opener-policy": "same-origin",
        "cross-origin-embedder-policy": "require-corp",
        "cache-control": "no-store",
      });
      if (req.method === "HEAD") res.end();
      else res.end(body);
    } catch (error) {
      log(`${options.appName}: request failed: ${String(error)}`);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end("internal error");
      }
    }
  });

  const uiPort = await listen(uiServer, requestedUiPort, host);
  const uiUrl = `http://${host}:${uiPort}/`;

  const wss = new WebSocketServer({ noServer: true, maxPayload: maxFrameBytes + FRAME_SLACK_BYTES });
  const contexts = new WeakMap<WebSocket, unknown>();

  let relayServer: Server | null = null;
  let relayPort: number;
  let relayUrl: string;

  if (options.relayPort === false) {
    // Single-port mode: WebSocket upgrades share the UI origin. There is no
    // second server and therefore no relay-only 426 response.
    relayPort = uiPort;
    relayUrl = `ws://${host}:${uiPort}/`;
  } else {
    const requestedRelayPort = options.relayPort ?? options.defaultRelayPort ?? 8787;
    relayServer = createServer((_req, res) => {
      const body = JSON.stringify({
        error: "upgrade required",
        message: `${options.appName}: this port speaks WebSocket only. Open the UI at ${uiUrl}`,
        uiUrl,
      });
      res.writeHead(426, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        connection: "close",
      });
      res.end(body);
    });

    try {
      relayPort = await listen(relayServer, requestedRelayPort, host);
    } catch (error) {
      await closeServer(uiServer);
      throw error;
    }
    relayUrl = `ws://${host}:${relayPort}/`;
  }

  const upgradeServer = relayServer ?? uiServer;

  upgradeServer.on("upgrade", (req, socket, head) => {
    void (async () => {
      let decision: unknown;
      try {
        decision = options.onWsUpgrade ? await options.onWsUpgrade(req) : undefined;
      } catch (error) {
        log(`${options.appName}: onWsUpgrade failed: ${String(error)}`);
        rejectUpgrade(socket, 500, "upgrade handler failed");
        return;
      }
      if (decision === false || (isRecord(decision) && decision["reject"] === true)) {
        const status = isRecord(decision) && typeof decision["status"] === "number" ? decision["status"] : 403;
        const reason =
          isRecord(decision) && typeof decision["reason"] === "string" ? decision["reason"] : "upgrade rejected";
        rejectUpgrade(socket, status, reason);
        return;
      }
      const context = isRecord(decision) && "context" in decision ? decision["context"] : undefined;
      wss.handleUpgrade(req, socket, head, (ws) => {
        contexts.set(ws, context);
        wss.emit("connection", ws, req);
      });
    })();
  });

  wss.on("connection", (ws: WebSocket, req: IncomingMessage) => {
    const context = contexts.get(ws);
    let closeNotified = false;
    ws.on("close", (code: number, reason: Buffer) => {
      // `terminate()` also emits `close`; guard so cleanup runs exactly once.
      if (closeNotified) return;
      closeNotified = true;
      const info: WsCloseInfo = {
        context,
        req,
        code,
        reason: reason && reason.length > 0 ? reason.toString("utf8") : "",
      };
      try {
        void Promise.resolve(options.onWsClose?.(info)).catch((error: unknown) => {
          log(`${options.appName}: onWsClose failed: ${String(error)}`);
        });
      } catch (error) {
        log(`${options.appName}: onWsClose failed: ${String(error)}`);
      }
    });
    ws.on("message", (raw: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      const bytes = frameBytes(raw);
      if (bytes > maxFrameBytes) {
        ws.send(JSON.stringify({ error: `frame exceeds ${maxFrameBytes} bytes` }));
        ws.close(1009, "frame too large");
        return;
      }
      const buffer = bufferOf(raw);
      let data: unknown = buffer;
      if (!isBinary) {
        const text = buffer.toString("utf8");
        try {
          data = JSON.parse(text);
        } catch {
          data = text;
        }
      }
      const send = (payload: unknown): void => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (Buffer.isBuffer(payload) || payload instanceof Uint8Array) {
          ws.send(payload, { binary: true });
          return;
        }
        if (payload instanceof ArrayBuffer) {
          ws.send(Buffer.from(payload), { binary: true });
          return;
        }
        if (typeof payload === "string") {
          ws.send(payload);
          return;
        }
        ws.send(JSON.stringify(payload));
      };
      void Promise.resolve(
        options.onWsMessage?.({ data, isBinary, context, req, send }),
      ).catch((error: unknown) => {
        log(`${options.appName}: onWsMessage failed: ${String(error)}`);
        send({ error: String(error instanceof Error ? error.message : error) });
      });
    });
  });

  if (!options.noOpen && options.openBrowser !== false) {
    openBrowser(uiUrl);
  }

  let closed = false;
  return {
    uiPort,
    relayPort,
    uiUrl,
    relayUrl,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((done) => wss.close(() => done()));
      await Promise.all([closeServer(uiServer), closeServer(relayServer)]);
    },
  };
}

/** Exported for tests and for callers that want the same media-type table. */
export const LOOPBACK_MEDIA_TYPES = MEDIA_TYPES;

/** Exported for tests: the directory a resolved UI path must stay under. */
export function resolveUiFile(uiDir: string, pathname: string): string | null {
  if (
    pathname.includes("\0") ||
    pathname.includes("\\") ||
    pathname.split("/").includes("..")
  ) {
    return null;
  }
  const normalized = posix.normalize(pathname);
  const base = resolve(uiDir);
  const relative = normalized === "/" ? "index.html" : normalized.replace(/^\/+/, "");
  const file = resolve(join(base, relative));
  return isPathWithin(base, file) ? file : null;
}
