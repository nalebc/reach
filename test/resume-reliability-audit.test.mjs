import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import express from "express";
import React from "react";
import { WebSocket, WebSocketServer } from "ws";
import { startDom } from "./dom/harness.mjs";
import { serveBuild } from "../server/delivery.mjs";
import { publicStartHandler } from "../server/public-start.mjs";
import { DevicePresence, presenceConnection } from "../server/presence.mjs";
import { listenPrivateIngress } from "../server/tailscale-auth.mjs";
import { createReach } from "../server/index.mjs";
import { ALL_SCOPES } from "../server/core.mjs";

const listen = (server) =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const close = (server) => new Promise((resolve) => server.close(resolve));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("AUDIT-1a: missing /assets/* chunk returns 404 no-store, never index.html", async (t) => {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), "reach-audit-delivery-"));
  t.after(() => fs.rmSync(dist, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dist, "assets"), { recursive: true });
  fs.writeFileSync(path.join(dist, "index.html"), "<!doctype html><html><body>Reach</body></html>");
  fs.writeFileSync(path.join(dist, "assets", "app-abc.js"), "console.log('ok');");

  const app = express();
  serveBuild(app, express, dist);
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).type("text/plain").send(err.message || "Error");
  });
  const server = http.createServer(app);
  const port = await listen(server);
  t.after(() => close(server));

  const res = await fetch(`http://127.0.0.1:${port}/assets/old-chunk-deadbeef.js`);
  assert.equal(res.status, 404, "missing /assets/* must return 404, not 200 index.html");
  assert.match(String(res.headers.get("cache-control") || ""), /no-store/i);
});

test("AUDIT-1b: deleted .br asset falls back to uncompressed file in delivery.mjs and public-start.mjs", async (t) => {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), "reach-audit-br-"));
  t.after(() => fs.rmSync(dist, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dist, "assets"), { recursive: true });
  fs.writeFileSync(path.join(dist, "index.html"), "<!doctype html><html></html>");
  fs.writeFileSync(path.join(dist, "start.html"), "<!doctype html><html></html>");
  const raw = path.join(dist, "assets", "chunk-123.js");
  const br = raw + ".br";
  fs.writeFileSync(raw, "export const ok = 1;\n");
  fs.writeFileSync(br, Buffer.from("fake-br"));

  const app = express();
  serveBuild(app, express, dist);
  app.use((err, _req, res, _next) => res.status(err.status || 500).send(err.message));
  const server = http.createServer(app);
  const port = await listen(server);
  t.after(() => close(server));

  // Warm cache with .br present.
  const first = await fetch(`http://127.0.0.1:${port}/assets/chunk-123.js`, {
    headers: { "Accept-Encoding": "br" },
  });
  assert.equal(first.status, 200);

  // Also warm public-start handler.
  const pubHandler = publicStartHandler({
    dist,
    privateOrigin: "https://demo.example.ts.net",
    name: "Demo",
    instance: "inst-1",
  });
  const pubServer = http.createServer(pubHandler);
  const pubPort = await listen(pubServer);
  t.after(() => close(pubServer));
  const pubFirst = await fetch(`http://127.0.0.1:${pubPort}/assets/chunk-123.js`, {
    headers: { "Accept-Encoding": "br" },
  });
  assert.equal(pubFirst.status, 200);

  // Delete .br (simulating asset rebuild/prune race).
  fs.unlinkSync(br);

  const second = await fetch(`http://127.0.0.1:${port}/assets/chunk-123.js`, {
    headers: { "Accept-Encoding": "br" },
  });
  assert.equal(second.status, 200, "delivery.mjs must fall back to uncompressed asset");
  assert.equal(await second.text(), "export const ok = 1;\n");

  const pubSecond = await fetch(`http://127.0.0.1:${pubPort}/assets/chunk-123.js`, {
    headers: { "Accept-Encoding": "br" },
  });
  assert.equal(pubSecond.status, 200, "public-start.mjs must fall back to uncompressed asset");
  assert.equal(await pubSecond.text(), "export const ok = 1;\n");
});

test("AUDIT-2: peerFetch composes caller AbortSignal with request timeout", async (t) => {
  const dom = await startDom();
  t.after(() => dom.close());
  const { peerFetch } = await dom.load("src/api.ts");

  let capturedSignal = null;
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = async (_url, init) => {
    capturedSignal = init?.signal;
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  };

  const caller = new AbortController();
  const origTimeout = AbortSignal.timeout;
  let timeoutRequestedMs = null;
  AbortSignal.timeout = (ms) => {
    timeoutRequestedMs = ms;
    return origTimeout(ms);
  };
  t.after(() => { AbortSignal.timeout = origTimeout; });

  await peerFetch(
    { id: "p1", name: "Mac", url: "https://demo.example.ts.net", token: "tok", platform: "darwin" },
    "/api/device",
    { signal: caller.signal },
  );

  assert.ok(timeoutRequestedMs !== null && timeoutRequestedMs > 0, "peerFetch must still create a timeout signal when caller passes signal");
  assert.notEqual(capturedSignal, caller.signal, "peerFetch must compose timeout + caller signal rather than passing caller signal raw");
  caller.abort(new DOMException("unmount", "AbortError"));
  assert.equal(capturedSignal.aborted, true, "composed signal must still abort when caller aborts");
});

test("AUDIT-3: funnel agent request composes caller AbortSignal with request timeout", async (t) => {
  const dom = await startDom();
  t.after(() => dom.close());
  const { createFunnelAgent } = await dom.load("src/funnel-agent.ts");

  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign", "verify"],
  );
  const store = new Map();
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => { store.set(k, v); },
    removeItem: (k) => { store.delete(k); },
  };
  const origin = "https://demo.example.ts.net";
  const peer = {
    id: "f1",
    name: "Mac",
    url: origin,
    token: "agent-token",
    platform: "darwin",
    transport: "funnel",
    sessionId: "sess-1",
  };
  store.set("reach.funnel-agent", JSON.stringify({
    id: "sess-1",
    origin,
    invitation: "a".repeat(43),
    approved: true,
    session: { peer, expiresAt: Date.now() + 3600_000 },
  }));

  let capturedSignal = null;
  const origTimeout = AbortSignal.timeout;
  let timeoutRequestedMs = null;
  AbortSignal.timeout = (ms) => {
    timeoutRequestedMs = ms;
    return origTimeout(ms);
  };
  t.after(() => { AbortSignal.timeout = origTimeout; });

  const agent = createFunnelAgent({
    origin,
    storage,
    keys: {
      read: async () => pair,
      write: async () => {},
      remove: async () => {},
    },
    crypto,
    fetch: async (_url, init) => {
      capturedSignal = init?.signal;
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });

  const caller = new AbortController();
  await agent.request(peer, "/api/terminals", { signal: caller.signal });
  assert.ok(timeoutRequestedMs !== null && timeoutRequestedMs > 0, "funnel request must still create a timeout when caller passes signal");
  assert.notEqual(capturedSignal, caller.signal, "funnel request must compose caller signal with timeout");
  caller.abort(new DOMException("unmount", "AbortError"));
  assert.equal(capturedSignal.aborted, true, "composed signal must still abort when caller aborts");
});

test("AUDIT-4: nav-history reloadFromBase clears reloading latch on pageshow or fallback timer", async (t) => {
  const dom = await startDom();
  t.after(() => dom.close());
  const { seedBase, pushPage, reloadFromBase, leavingForReload, forgetReload } =
    await dom.load("src/nav-history.ts");
  t.after(() => forgetReload());

  seedBase();
  pushPage("sessions", 0);
  let reloaded = 0;
  reloadFromBase(() => { reloaded++; }, { wait: 30, recover: 60 });
  assert.equal(leavingForReload(), true);

  // If browser survives or restores from bfcache, pageshow must clear the latch.
  dom.window.dispatchEvent(new dom.window.Event("pageshow"));
  assert.equal(leavingForReload(), false, "pageshow must clear reloading latch");

  // Also test fallback timer when no pageshow fires.
  pushPage("files", 0);
  reloadFromBase(() => { reloaded++; }, { wait: 20, recover: 50 });
  assert.equal(leavingForReload(), true);
  await delay(90);
  assert.equal(reloaded >= 1, true);
  assert.equal(leavingForReload(), false, "recover timer must clear reloading latch");
});

test("AUDIT-5a: server/presence advertises heartbeat and answers ping with pong instead of 4001", async (t) => {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  t.after(() => new Promise((r) => {
    for (const client of wss.clients) client.terminate();
    wss.close(r);
  }));
  await new Promise((r) => wss.once("listening", r));
  const port = wss.address().port;

  const presence = new DevicePresence();
  wss.on("connection", (ws) => {
    presenceConnection(ws, {
      verify: (tok) => (tok === "good" ? { id: "c1", name: "Phone", scopes: ["admin"] } : null),
      presence,
      activity: () => "connected",
    });
  });

  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  t.after(() => ws.terminate());
  const messages = [];
  let closeCode = null;
  ws.on("message", (d) => messages.push(JSON.parse(d.toString())));
  ws.on("close", (code) => { closeCode = code; });
  await new Promise((r) => ws.once("open", r));

  ws.send(JSON.stringify({ type: "auth", token: "good", kind: "phone" }));
  await delay(60);
  assert.equal(messages[0]?.type, "presence");
  assert.equal(messages[0]?.heartbeat, true, "presence snapshot should advertise heartbeat: true");

  ws.send(JSON.stringify({ type: "ping" }));
  await delay(60);
  assert.equal(closeCode, null, "presence must not close with 4001 on ping");
  assert.ok(messages.some((m) => m.type === "pong"), "presence must reply with { type: 'pong' }");
});

test("AUDIT-5b: useFleetConnections pauses reconnect while hidden and probes half-open OPEN socket on wake", async (t) => {
  const dom = await startDom();
  t.after(() => dom.close());

  const sockets = [];
  class FakeWS {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = 0;
    sent = [];
    onopen = null;
    onmessage = null;
    onclose = null;
    onerror = null;
    constructor(url) {
      this.url = String(url);
      sockets.push(this);
    }
    open() {
      this.readyState = 1;
      this.onopen?.({});
    }
    receive(obj) {
      this.onmessage?.({ data: JSON.stringify(obj) });
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close(code = 1000) {
      this.readyState = 3;
      this.onclose?.({ code });
    }
  }
  dom.window.WebSocket = FakeWS;
  globalThis.WebSocket = FakeWS;

  const { useFleetConnections } = await dom.load("src/useFleetConnections.ts");
  const peers = [{ id: "p1", name: "Mac", url: "https://demo.example.ts.net", token: "tok", platform: "darwin" }];
  let latest;
  function Probe() {
    latest = useFleetConnections(peers);
    return React.createElement("div", null, latest.p1?.state || "");
  }
  const view = await dom.render(React.createElement(Probe));
  t.after(() => view.unmount());

  assert.equal(sockets.length, 1);
  const ws1 = sockets[0];
  ws1.open();
  ws1.receive({ type: "presence", heartbeat: true, devices: [] });
  await delay(20);
  assert.equal(latest.p1?.state, "connected");

  // Simulate short wake / network change where ws1 stays OPEN (zombie) and does NOT answer ping.
  dom.window.dispatchEvent(new dom.window.Event("online"));
  await delay(30);
  assert.ok(
    ws1.sent.some((m) => m.type === "ping"),
    "useFleetConnections must send a ping probe to verify an OPEN socket on wake",
  );
  // Wait past the 3.5s pong deadline -> must reconnect!
  await delay(3700);
  assert.ok(sockets.length >= 2, "unanswered ping probe must trigger reconnect");

  // Now hide the page and drop the socket -> must NOT churn reconnect while hidden.
  Object.defineProperty(dom.document, "hidden", { value: true, configurable: true });
  dom.document.dispatchEvent(new dom.window.Event("visibilitychange"));
  const countBeforeClose = sockets.length;
  sockets[sockets.length - 1].close(1006);
  await delay(1200);
  assert.equal(sockets.length, countBeforeClose, "must not open new presence sockets while document.hidden");
});

test("AUDIT-6: Sessions.tsx probes OPEN terminal socket on short foreground return instead of waiting 12s", async (t) => {
  const dom = await startDom({
    fakes: {
      "@xterm/xterm": "test/dom/fakes/xterm.mjs",
      "@xterm/addon-fit": "test/dom/fakes/xterm.mjs",
    },
  });
  t.after(() => dom.close());

  const sockets = [];
  class FakeWS {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = 0;
    sent = [];
    onopen = null;
    onmessage = null;
    onclose = null;
    onerror = null;
    constructor(url) {
      this.url = String(url);
      sockets.push(this);
    }
    open() {
      this.readyState = 1;
      this.onopen?.({});
    }
    receive(obj) {
      this.onmessage?.({ data: JSON.stringify(obj) });
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close(code = 1000) {
      this.readyState = 3;
      this.onclose?.({ code });
    }
  }
  dom.window.WebSocket = FakeWS;
  globalThis.WebSocket = FakeWS;
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

  const { TerminalView } = await dom.load("src/Sessions.tsx");
  const peer = { id: "p1", name: "Mac", url: "https://demo.example.ts.net", token: "tok", platform: "darwin" };
  const sessions = [{ id: "s1", title: "zsh", status: "running", cwd: "/tmp", createdAt: Date.now() }];
  const view = await dom.render(
    React.createElement(TerminalView, {
      desktopTerminals: false,
      peer,
      sessions,
      selected: "s1",
      onSelect: () => {},
      onNew: () => {},
      onRefresh: () => {},
      toast: () => {},
      source: "reach",
      setSource: () => {},
      onExit: () => {},
    }),
  );
  t.after(() => view.unmount());

  await dom.waitFor(() => sockets.length === 1);
  const ws1 = sockets[0];
  ws1.open();
  ws1.receive({ type: "snapshot", data: "$ ", heartbeat: true });
  await delay(50);

  // Brief foreground switch (1s hide -> show; well under 12s).
  Object.defineProperty(dom.document, "hidden", { value: true, configurable: true });
  dom.document.dispatchEvent(new dom.window.Event("visibilitychange"));
  await delay(100);
  Object.defineProperty(dom.document, "hidden", { value: false, configurable: true });
  dom.document.dispatchEvent(new dom.window.Event("visibilitychange"));
  await delay(50);

  assert.ok(
    ws1.sent.some((m) => m.type === "ping") || sockets.length >= 2,
    "terminal must immediately probe with ping (or reconnect) on foreground return",
  );
});

test("AUDIT-7: useSessionLive pauses background polling on hide and resumes on visibility", async (t) => {
  const dom = await startDom();
  t.after(() => dom.close());

  const signals = [];
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = (_url, init) => {
    const sig = init?.signal;
    signals.push(sig);
    return new Promise((_resolve, reject) => {
      sig?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    });
  };
  dom.window.fetch = globalThis.fetch;

  const { useSessionLive } = await dom.load("src/agent-sessions.ts");
  const peer = { id: "p1", name: "Mac", url: "https://demo.example.ts.net", token: "tok", platform: "darwin" };
  function Probe() {
    useSessionLive(peer, { agent: "codex", id: "c1" });
    return React.createElement("div");
  }
  const view = await dom.render(React.createElement(Probe));
  t.after(() => view.unmount());

  await dom.waitFor(() => signals.length === 1);
  assert.equal(signals[0].aborted, false);

  // Hide the page -> active long-poll must abort and no new poll should start while hidden.
  Object.defineProperty(dom.document, "hidden", { value: true, configurable: true });
  dom.document.dispatchEvent(new dom.window.Event("visibilitychange"));
  await delay(80);
  assert.equal(signals[0].aborted, true, "hiding page must abort in-flight /live long-poll");
  assert.equal(signals.length, 1, "must not start a new /live poll while document.hidden");

  // Show the page -> poll resumes immediately.
  Object.defineProperty(dom.document, "hidden", { value: false, configurable: true });
  dom.document.dispatchEvent(new dom.window.Event("visibilitychange"));
  await dom.waitFor(() => signals.length === 2);
});

for (const stalled of [1, 2]) test(`AUDIT-8: AgentSession aborts stalled transcript read ${stalled} on foreground resume`, async (t) => {
  const dom = await startDom();
  t.after(() => dom.close());

  let readCount = 0;
  let stalledSignal = null;
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  globalThis.fetch = (url, init) => {
    const u = String(url);
    if (u.includes("/api/sessions/codex/s1?")) {
      readCount++;
      if (readCount < stalled) {
        return Promise.resolve(new Response(JSON.stringify({
          session: { agent: "codex", id: "s1", title: "Test", status: "idle", updatedAt: Date.now() },
          items: [{ id: "m1", role: "user", kind: "text", text: "hi" }],
          before: null,
          version: "v1",
        }), { status: 200, headers: { "Content-Type": "application/json" } }));
      }
      if (readCount === stalled) {
        stalledSignal = init?.signal;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
      }
      return Promise.resolve(new Response(JSON.stringify({
        session: { agent: "codex", id: "s1", title: "Test", status: "idle", updatedAt: Date.now() },
        items: [
          { id: "m1", role: "user", kind: "text", text: "hi" },
          { id: "m2", role: "assistant", kind: "text", text: "fresh-after-wake" },
        ],
        before: null,
        version: "v2",
      }), { status: 200, headers: { "Content-Type": "application/json" } }));
    }
    if (u.includes("/live")) {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    }
    return Promise.resolve(new Response(JSON.stringify({ models: [], mode: null, sessions: [], agents: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
  };
  dom.window.fetch = globalThis.fetch;

  const { default: AgentSession } = await dom.load("src/AgentSession.tsx");
  const peer = { id: "p1", name: "Mac", url: "https://demo.example.ts.net", token: "tok", platform: "darwin" };
  const initial = {
    agent: "codex",
    id: "s1",
    title: "Test",
    cwd: "/work/app",
    branch: "main",
    origin: "app",
    inApp: true,
    status: "idle",
    preview: "",
    archived: false,
    updatedAt: Date.now(),
    createdAt: Date.now(),
  };
  const view = await dom.render(
    React.createElement(AgentSession, {
      peer,
      session: initial,
      siblings: [initial],
      onSelect: () => {},
      onBack: () => {},
      health: [{ agent: "codex", installed: true, signedIn: true, supported: true }],
    }),
  );
  t.after(() => view.unmount());

  await dom.waitFor(() => readCount >= 1);
  if (stalled === 2) {
    dom.window.dispatchEvent(new dom.window.Event("online"));
    await dom.waitFor(() => readCount >= 2);
  }
  assert.ok(stalledSignal, "readSession must pass an AbortSignal to fetch");

  // Simulate time passing while hidden, then foreground resume.
  const origNow = Date.now;
  let offset = 0;
  Date.now = () => origNow() + offset;
  t.after(() => { Date.now = origNow; });
  offset = 5000;
  Object.defineProperty(dom.document, "hidden", { value: true, configurable: true });
  dom.document.dispatchEvent(new dom.window.Event("visibilitychange"));
  offset = 8000;
  Object.defineProperty(dom.document, "hidden", { value: false, configurable: true });
  dom.document.dispatchEvent(new dom.window.Event("visibilitychange"));

  await dom.waitFor(() => readCount > stalled, 2000);
  assert.equal(stalledSignal.aborted, true, "stale pre-sleep transcript read must be aborted on resume");
});

test("AUDIT-9: browser-node existingBrowserNode recovers after standby startup timeout when node wakes", async (t) => {
  const dom = await startDom();
  t.after(() => dom.close());

  const hex = (s) => Buffer.from(s, "utf8").toString("hex");
  const profileKey = "profile-audit";
  const privKey = "privkey:" + "ab".repeat(32);
  const machineKey = "privkey:" + "cd".repeat(32);
  dom.window.localStorage.setItem("reach.tailnet:_current-profile", hex(profileKey));
  dom.window.localStorage.setItem(
    "reach.tailnet:_profiles",
    hex(JSON.stringify({ "1": { ID: "1", Key: profileKey, NodeID: "node-1", ControlURL: "https://controlplane.tailscale.com" } })),
  );
  dom.window.localStorage.setItem("reach.tailnet:_machinekey", hex(machineKey));
  dom.window.localStorage.setItem(
    `reach.tailnet:${profileKey}`,
    hex(JSON.stringify({ Config: { NodeID: "node-1", PrivateNodeKey: privKey } })),
  );

  let stateCb = null;
  let running = false;
  let wakes = 0;
  const fakeNode = {
    start(cb) { stateCb = cb; },
    login() {},
    logout() {},
    status() { return { self: { state: running ? "Running" : "Starting" }, peers: [] }; },
    wake() {
      wakes++;
      // After wake, node finishes coming online quickly.
      setTimeout(() => {
        running = true;
        stateCb?.state("Running");
      }, 30);
    },
    fetch() { throw Error("unused"); },
    websocket() { throw Error("unused"); },
  };
  globalThis.reachTailnet = () => fakeNode;
  dom.window.reachTailnet = () => fakeNode;
  globalThis.Go = class {
    importObject = {};
    run() { return new Promise(() => {}); }
  };
  dom.window.Go = globalThis.Go;
  const origAppend = dom.document.head.append.bind(dom.document.head);
  dom.document.head.append = (...nodes) => {
    origAppend(...nodes);
    for (const node of nodes) {
      if (node?.tagName === "SCRIPT") queueMicrotask(() => node.onload?.());
    }
  };
  const origFetch = globalThis.fetch;
  const origInstantiateStreaming = WebAssembly.instantiateStreaming;
  t.after(() => {
    delete globalThis.reachTailnet;
    delete globalThis.Go;
    globalThis.fetch = origFetch;
    WebAssembly.instantiateStreaming = origInstantiateStreaming;
  });
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith(".js")) return new Response("", { status: 200, headers: { "Content-Type": "text/javascript" } });
    return new Response(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]), { status: 200, headers: { "Content-Type": "application/wasm" } });
  };
  dom.window.fetch = globalThis.fetch;
  WebAssembly.instantiateStreaming = async () => ({ instance: { exports: {} } });

  // Speed up the 8s startup timer in this test only.
  const origSetTimeout = globalThis.setTimeout;
  const origWinSetTimeout = dom.window.setTimeout;
  const patchedTimeout = (fn, ms, ...args) => origSetTimeout(fn, ms === 8000 ? 40 : ms, ...args);
  globalThis.setTimeout = patchedTimeout;
  dom.window.setTimeout = patchedTimeout;
  t.after(() => {
    globalThis.setTimeout = origSetTimeout;
    dom.window.setTimeout = origWinSetTimeout;
  });

  const { existingBrowserNode } = await dom.load("src/browser-node.ts");

  const config = {
    product: "Reach",
    origin: "https://demo.example.ts.net",
    name: "Demo",
    instance: "inst-1",
    tailnet: { wasm: "t.wasm", exec: "wasm_exec.js" },
  };
  // First attempt times out -> returns null.
  const first = await existingBrowserNode(config, { wake: false });
  assert.equal(first, null);

  // Second attempt with wake: true must wake standby and wait briefly for Running, not immediately return null!
  const second = await existingBrowserNode(config, { wake: true });
  assert.ok(wakes >= 1, "existingBrowserNode must wake the standby node");
  assert.equal(second, fakeNode, "existingBrowserNode must return the recovered node once Running");
});

test("AUDIT-10: listenPrivateIngress sets keepAliveTimeout >= 100s behind Tailscale Serve", { skip: process.platform === "win32" && "Unix socket ingress is POSIX-only" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reach-audit-ingress-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const socketPath = path.join(dir, "ingress.sock");
  const server = await listenPrivateIngress({
    socketPath,
    app: (_req, res) => res.end("ok"),
    upgrade: () => {},
    resolveIdentity: async () => null,
    publicApp: (_req, res) => res.end("pub"),
  });
  t.after(() => new Promise((r) => server.close(r)));
  assert.ok(server.keepAliveTimeout >= 100000, `expected keepAliveTimeout >= 100000, got ${server.keepAliveTimeout}`);
  assert.ok(server.headersTimeout >= 105000, `expected headersTimeout >= 105000, got ${server.headersTimeout}`);
});

test("AUDIT-11: server/index.mjs terminates dead /ws/screen and /ws/screen-sound sockets via ping/pong heartbeat", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reach-audit-ws-"));
  const reach = await createReach({
    roots: [dir],
    dataDir: path.join(dir, "private"),
    terminalPingMs: 100,
    platform: "darwin",
  });
  t.after(async () => {
    await reach.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((r) => reach.server.listen(0, "127.0.0.1", r));
  const port = reach.server.address().port;
  const owner = reach.auth.issue("Audit Phone", ALL_SCOPES);

  for (const route of ["/ws/screen", "/ws/screen-sound"]) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${route}`, {
      // Suppress automatic pong responses to simulate a half-open dead mobile socket.
      autoPong: false,
    });
    t.after(() => { try { ws.terminate(); } catch {} });
    await new Promise((r) => ws.once("open", r));
    // Stay connected (auth happens or waits; heartbeat must terminate any silent dead socket).
    // Authenticate on screen/sound if possible; even pre-auth or post-auth, ping/pong must run.
    let pingSeen = false;
    ws.on("ping", () => { pingSeen = true; });
    const closed = await Promise.race([
      new Promise((resolve) => ws.once("close", () => resolve(true))),
      delay(450).then(() => false),
    ]);
    assert.equal(pingSeen, true, `${route} must send server WebSocket ping frames`);
    assert.equal(closed, true, `${route} must terminate an unresponsive dead socket via ping/pong heartbeat`);
  }
});
