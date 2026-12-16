import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import http from "node:http";
import crypto from "node:crypto";
import { tailscaleJson } from "../scripts/tailscale.mjs";
import { fail, hash } from "./core.mjs";

// Never exported as an HTTP header. Only the filesystem-protected listener can
// set this marker. The host OS user/root is trusted, just like clients.json.
const trusted = new WeakSet();
const ingress = new WeakSet();
// Tailscale's Unix-socket proxy rewrites Host to localhost and overwrites
// X-Forwarded-Host with the original authority. Trust that value only on the
// protected listener, including Funnel requests, without granting identity.
export const serveRequestHost = (req) =>
  ingress.has(req)
    ? req.headers["x-forwarded-host"] || req.headers.host
    : req.headers.host;
export const identityBinding = (identity) => ({
  userId: identity.userId,
  nodeId: identity.nodeId,
});
export const sameIdentity = (a, b) =>
  !!a && !!b && a.userId === b.userId && a.nodeId === b.nodeId;
export const ownerIdentity = (identity, owner) =>
  !!identity &&
  !identity.tagged &&
  identity.userId === owner?.userId &&
  identity.validUntil > Date.now();
export function serveSocketPath(
  root,
  {
    platform = process.platform,
    home = os.homedir(),
    uid = process.getuid?.(),
    exists = fs.existsSync,
  } = {},
) {
  const paths = platform === "darwin" ? path.posix : path;
  const suffix = hash(paths.resolve(root)).slice(0, 12);
  let base = platform === "darwin" ? "/tmp" : os.tmpdir();
  if (platform === "darwin") {
    // Sandboxed Tailscale variants may only dial Unix sockets in their app group.
    // Match the CLI's macOS-before-macsys discovery order. No Tailscale files are
    // read or changed: Reach owns only its r-<checkout hash> directory.
    for (const group of [
      "W5364U7YZB.group.io.tailscale.ipn.macos",
      "W5364U7YZB.io.tailscale.ipn.macsys",
    ]) {
      const candidate = paths.join(home, "Library/Group Containers", group);
      if (exists(candidate)) {
        base = candidate;
        break;
      }
    }
  }
  const at = (n) =>
    paths.join(
      base,
      base === "/tmp" || platform !== "darwin"
        ? `reach-${uid}-${suffix.slice(0, n)}`
        : `r-${suffix.slice(0, n)}`,
      "s",
    );
  // A long account name puts Tailscale's app folder deep; Reach's own folder
  // in it takes a shorter name then (a computer set up before keeps its own).
  const limit = platform === "darwin" ? 104 : 108;
  const socket = [at(12), at(6)].find((p) => Buffer.byteLength(p) < limit);
  if (!socket)
    throw Error(
      base.includes("ipn.macos")
        ? `Your Mac account's folder (${home}) is too long for the App Store version of Tailscale, which can only reach Reach through a short path. Install Tailscale's standalone app from https://tailscale.com/download/mac instead, or use a Mac account with a shorter name.`
        : `Your home folder (${home}) is too long for Tailscale's private socket. Use an account with a shorter name; device approval can't start safely otherwise.`,
    );
  return socket;
}
export function whoisIdentity(value) {
  const node = value?.Node,
    user = value?.UserProfile;
  if (
    !node?.StableID ||
    node.Expired ||
    (node.KeyExpiry &&
      Date.parse(node.KeyExpiry) > 0 &&
      Date.parse(node.KeyExpiry) <= Date.now())
  )
    throw fail(403, "This Tailscale device is no longer authorized.");
  const tagged = Array.isArray(node.Tags) && node.Tags.length > 0;
  if (!tagged && (!user?.ID || String(node.User) !== String(user.ID)))
    throw fail(403, "Tailscale could not verify this account.");
  return {
    nodeId: String(node.StableID),
    userId: tagged ? "" : String(user.ID),
    login: tagged ? "" : user.LoginName,
    nodeName: String(node.ComputedName || node.Name || "Device")
      .replace(/\.$/, "")
      .slice(0, 160),
    tagged,
  };
}
export function createIdentityResolver({
  lookup = (ip) => tailscaleJson(["whois", "--json", ip]),
  now = Date.now,
  // A device's identity is asked of Tailscale again after this long. Each ask
  // starts the Tailscale CLI (~0.1 s), but an address that now belongs to
  // another device must lose its open connections within seconds
  // (tailscale-auth.test.mjs), so it stays short.
  ttlMs = 2000,
} = {}) {
  const cache = new Map();
  return async (req) => {
    if (!trusted.has(req) || fromInternet(req)) return null;
    // The private liveness check consumes no identity. It must still answer
    // when the CLI used for both Serve status and WhoIs is stalled.
    if (req.method === "GET" && req.url === "/api/health" && !req.headers.upgrade) return null;
    const ip = req.headers["x-forwarded-for"];
    // Serve overwrites X-Forwarded-For with the actual source; never accept a
    // client supplied chain, host name, port or arbitrary CLI argument.
    if (typeof ip !== "string" || !net.isIP(ip)) return null;
    let entry = cache.get(ip);
    if (!entry || entry.until <= now()) {
      if (cache.size >= 256) cache.clear();
      entry = {
        until: now() + ttlMs,
        value: Promise.resolve()
          .then(() => lookup(ip))
          .then(whoisIdentity)
          .catch(() => null),
      };
      cache.set(ip, entry);
    }
    const value = await entry.value;
    if (!value || (!value.tagged && !req.headers["tailscale-user-login"]))
      return null;
    return { ...value, validUntil: entry.until + 5000 };
  };
}
// Tailscale marks each request that came from the internet (Funnel) and strips
// the mark from everything else, including a copy sent by the client.
export const fromInternet = (req) =>
  req.headers["tailscale-funnel-request"] !== undefined;
// macOS can hold a filesystem operation pending a privacy decision.
// Leave the event loop available for status, diagnostics and shutdown.
async function preparePrivateSocket(socketPath, signal) {
  const dir = path.dirname(socketPath);
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await fs.promises.lstat(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid())
    throw Error("Unsafe Reach socket directory.");
  // Reopening an already private directory must not require another metadata
  // write. Protected filesystem locations can block that redundant operation
  // before the private listener is available to answer a reconnect.
  if ((stat.mode & 0o7777) !== 0o700) await fs.promises.chmod(dir, 0o700);
  const inspect = () => fs.promises.lstat(socketPath, { bigint: true }).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  const old = await inspect();
  if (old) {
    if (!old.isSocket() || old.uid !== BigInt(process.getuid()))
      throw Error("Unsafe Reach socket path.");
    const alive = await new Promise((resolve, reject) => {
      const socket = net.connect(socketPath);
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", (e) =>
        ["ECONNREFUSED", "ENOENT"].includes(e.code)
          ? resolve(false)
          : reject(e),
      );
    });
    if (alive) throw Error("Reach's private listener is already running.");
    // The probe yields. Never retire a different entry found on return.
    const current = await inspect();
    if (current) {
      if (!current.isSocket() || current.uid !== old.uid || current.dev !== old.dev || current.ino !== old.ino)
        throw Error("Unsafe Reach socket path.");
      signal?.throwIfAborted();
      await fs.promises.unlink(socketPath).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }
}

// One address for everything: Tailscale may send the internet's requests here
// too (Funnel) and on the same connection as your devices'. Each request is
// sorted on its own: the internet only ever gets `publicApp` (the start page),
// never Reach; WebSockets from the internet are refused.
export async function listenPrivateIngress({
  socketPath,
  app,
  upgrade,
  resolveIdentity,
  publicApp,
  publicUpgrade = null,
  signal,
}) {
  if (process.platform === "win32")
    throw Error("Private Tailscale ingress requires POSIX socket ownership and permissions.");
  signal?.throwIfAborted();
  const waiting = setTimeout(() => {
    if (!signal?.aborted) console.warn(process.platform === "darwin"
      ? "Reach is waiting for its private connection. Check for a macOS permission prompt for the app running Reach."
      : "Reach is waiting for its private connection. Check access to the socket directory.");
  }, 3000);
  try {
    await preparePrivateSocket(socketPath, signal);
    return await bindPrivateSocket({ socketPath, signal, resolveIdentity, app, upgrade, publicApp, publicUpgrade });
  } finally {
    clearTimeout(waiting);
  }
}

async function bindPrivateSocket({ socketPath, signal, resolveIdentity, app, upgrade, publicApp, publicUpgrade }) {
  signal?.throwIfAborted();
  let ready = false;
  const prepare = async (req) => {
    trusted.add(req);
    req.reachIdentity = await resolveIdentity(req);
  };
  const server = http.createServer((req, res) => {
    if (!ready || signal?.aborted) return req.destroy();
    ingress.add(req);
    if (fromInternet(req)) {
      if (publicApp) return publicApp(req, res);
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Not found.");
    }
    prepare(req)
      .then(() => app(req, res))
      .catch(() => {
        res.writeHead(503);
        res.end();
      });
  });
  server.on("upgrade", (req, socket, head) => {
    if (!ready || signal?.aborted) return req.destroy();
    ingress.add(req);
    if (fromInternet(req)) {
      if (!publicUpgrade || !publicUpgrade(req)) return socket.destroy();
      Promise.resolve()
        .then(() => upgrade(req, socket, head))
        .catch(() => socket.destroy());
      return;
    }
    prepare(req)
      .then(() => upgrade(req, socket, head))
      .catch(() => socket.destroy());
  });
  // Serve keeps idle connections to its backend for 90 s: kept longer here
  // (matching listenKeyedIngress) so Node never closes an idle pooled socket
  // right as Tailscale Serve reuses it after a mobile sleep/wake.
  server.keepAliveTimeout = 100000;
  server.headersTimeout = 105000;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  try {
    signal?.throwIfAborted();
    await fs.promises.chmod(socketPath, 0o600);
    signal?.throwIfAborted();
    ready = true;
    return server;
  } catch (error) {
    server.close();
    server.closeAllConnections();
    throw error;
  }
}
export function trustedRequest(req) {
  return trusted.has(req);
}

// Windows (docs/parity/D-public-door.md): no Unix
// socket there, so Tailscale Serve proxies to a loopback port any local user
// can reach too. Its target carries a key as its path (/r-<key>), which
// tailscaled puts in front of every request it sends: a request counts as
// Tailscale's only with the key AND from Tailscale's own process (the peer
// check, server/tailscaled-peer.mjs). Made for each launch, never written down.
export const INGRESS_KEY = /^[A-Za-z0-9_-]{43}$/; // 256 bits, base64url
export const newIngressKey = () => crypto.randomBytes(32).toString("base64url");
export const keyedTarget = (port, key) => `http://127.0.0.1:${port}/r-${key}`;
// Takes the key out of anything Reach says or keeps: the key itself, any
// /r-<43 characters>, and any run of 12 or more of its characters, so a key
// cut anywhere is still gone. Made only in keyed mode: nothing else (a Mac's
// socket folder is r-<hash> too) ever changes.
export const keyRedactor = (key) => (text) =>
  String(text ?? "")
    .replaceAll(key, "…")
    .replace(/\/r-[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, "/r-…")
    .replace(/[A-Za-z0-9_-]{12,}/g, (run) => {
      for (let i = 0; i + 12 <= run.length; i++)
        if (key.includes(run.slice(i, i + 12))) return "…";
      return run;
    });
const thisComputer = new WeakSet();
// A keyed request whose source, as tailscaled sets it (never the client:
// X-Forwarded-For is replaced), is one of this PC's own Tailscale addresses:
// tailscaled serves the PC's own connections too, so any Windows user here
// could have sent it as the owner (docs/parity/D-public-door.md §0.8).
export const thisComputerRequest = (req) => thisComputer.has(req);
export async function listenKeyedIngress({
  key,
  app,
  upgrade,
  resolveIdentity,
  publicApp,
  publicUpgrade = null,
  peerCheck,
  // "" or why the route is closed now: "route" (another route leads to the
  // port) or "settings" (Tailscale's own no longer allow it).
  refuse = () => "",
  onRefused = () => {},
  selfIps = () => [],
  port = 0,
}) {
  if (typeof key !== "string" || !INGRESS_KEY.test(key))
    throw Error("Reach's private route key is malformed.");
  if (typeof peerCheck?.check !== "function")
    throw Error("Reach's private route needs Tailscale's connection check.");
  // Go's proxy always sends "/r-<key>/…": 47 bytes, compared in constant time.
  const expected = Buffer.from(`/r-${key}/`, "latin1");
  const keyed = (req) => {
    if (typeof req.url !== "string" || req.url.length < expected.length) return false;
    // UTF-8: anything but ASCII changes the length, never the comparison.
    const given = Buffer.from(req.url.slice(0, expected.length), "utf8");
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  };
  // Before Express sees it: originalUrl, redirects and logs never carry the key.
  const strip = (req) => {
    req.url = req.url.slice(expected.length - 1);
  };
  const acceptedAt = new WeakMap(); // socket -> when this listener accepted it
  const verified = new WeakMap(); // socket -> Promise<boolean>, until it closes
  const fromTailscaled = (socket) => {
    let answer = verified.get(socket);
    if (!answer) {
      answer = Promise.resolve()
        .then(() => peerCheck.check(socket, acceptedAt.get(socket)))
        .then(
          (ok) => ok === true,
          () => false,
        );
      verified.set(socket, answer);
      socket.once("close", () => verified.delete(socket));
    }
    return answer;
  };
  // Still the socket that was checked: a client that reset it meanwhile freed
  // its address pair for somebody else's connection.
  const open = (socket) => !socket.destroyed && socket.readable && socket.writable;
  const markSource = (req) => {
    const from = req.headers["x-forwarded-for"];
    if (typeof from === "string" && selfIps().includes(from)) thisComputer.add(req);
  };
  const prepare = async (req) => {
    trusted.add(req);
    req.reachIdentity = await resolveIdentity(req);
  };
  // No key: nothing else is asked (no peer check, no WhoIs), and the
  // connection ends with the answer.
  const notFound = (req, res) => {
    onRefused("key");
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" });
    res.end("Not found.", () => req.socket.destroy());
  };
  // continued: the client sent "Expect: 100-continue", answered only once
  // every check has passed (Node would answer it before any).
  const handle = async (req, res, continued = false) => {
    const why = refuse();
    if (why) {
      onRefused(why);
      return req.socket.destroy();
    }
    if (!keyed(req)) return notFound(req, res);
    // Not Tailscale's own process: not a byte back.
    if (!(await fromTailscaled(req.socket))) {
      onRefused("peer");
      return req.socket.destroy();
    }
    if (!open(req.socket) || refuse()) return req.socket.destroy();
    if (continued) res.writeContinue();
    strip(req);
    ingress.add(req);
    if (fromInternet(req)) {
      if (publicApp) return publicApp(req, res);
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Not found.");
    }
    markSource(req);
    prepare(req)
      .then(() => app(req, res))
      .catch(() => {
        res.writeHead(503);
        res.end();
      });
  };
  const server = http.createServer((req, res) => handle(req, res));
  server.on("checkContinue", (req, res) => handle(req, res, true));
  server.on("connection", (socket) => acceptedAt.set(socket, Date.now()));
  server.on("upgrade", async (req, socket, head) => {
    const why = refuse() || (keyed(req) ? "" : "key");
    if (why) {
      onRefused(why);
      return socket.destroy();
    }
    if (!(await fromTailscaled(socket))) {
      onRefused("peer");
      return socket.destroy();
    }
    if (!open(socket) || refuse()) return socket.destroy();
    strip(req);
    ingress.add(req);
    if (fromInternet(req)) {
      if (!publicUpgrade || !publicUpgrade(req)) return socket.destroy();
      Promise.resolve()
        .then(() => upgrade(req, socket, head))
        .catch(() => socket.destroy());
      return;
    }
    markSource(req);
    prepare(req)
      .then(() => upgrade(req, socket, head))
      .catch(() => socket.destroy());
  });
  // Unparseable: no bytes to a peer nobody checked.
  server.on("clientError", (_error, socket) => socket.destroy());
  // Serve keeps idle connections to its backend for 90 s: kept longer here, so
  // they're reused, not reopened (each new one is a peer check). This server
  // only; Reach's other listeners keep Node's defaults.
  server.keepAliveTimeout = 100000;
  server.headersTimeout = 105000;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return server;
}
