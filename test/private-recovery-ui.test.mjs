import test from "node:test";
import assert from "node:assert/strict";
import { startDom, typeInto } from "./dom/harness.mjs";

// Synthetic mobile DOM and private transports, not an OS VPN/network test.
const origin = "https://mac.t.ts.net";
const config = { product: "Reach", origin: origin + ":8443", home: origin, name: "Mac", instance: "i1", tailnet: null };
const peer = token => ({ id: "mac", computerId: "computer-1", name: "Mac", url: origin, token, platform: "darwin" });
const device = { id: "mac", computerId: "computer-1", name: "Mac", platform: "darwin", access: { kind: "device", scopes: ["admin", "files"], expiresAt: Date.now() + 60000 }, network: { connected: true, peers: [] }, capabilities: { files: true } };
const hex = value => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("hex");
const savedState = () => ({
  _machinekey: hex(`privkey:${"1".repeat(64)}`),
  "_current-profile": hex("profile-fixture"),
  _profiles: hex({ fixture: { ID: "fixture", Key: "profile-fixture", NodeID: "n-fixture" } }),
  "profile-fixture": hex({ Config: { PrivateNodeKey: `privkey:${"2".repeat(64)}`, NodeID: "n-fixture" } }),
});
const saveBrowserState = state => {
  for (const key of Object.keys(localStorage)) if (key.startsWith("reach.tailnet:")) localStorage.removeItem(key);
  for (const [key, value] of Object.entries(state)) localStorage.setItem(`reach.tailnet:${key}`, value);
};

test("a previously approved phone automatically leaves browser relay for its own native private credential", async () => {
  const dom = await startDom({ url: origin });
  dom.document.documentElement.dataset.connection = "browser";
  const calls = [], changes = [];
  const nativeFetch = async (url, init) => {
    calls.push([String(url), new Headers(init?.headers).get("Authorization")]);
    return Response.json(String(url).endsWith("/api/health") ? { product: "Reach", instance: "i1" } : device);
  };
  dom.window.fetch = nativeFetch;
  let stop;
  try {
    const { watchForApp } = await dom.load("/src/app-watch.ts");
    stop = watchForApp(config, 5, {
      mode: () => "browser",
      current: () => ({ peer: peer("BROWSER"), device }),
      peers: way => [peer(way === "native" ? "APP" : "BROWSER")],
      nativeFetch,
      browser: async () => { throw Error("the working browser node does not need starting"); },
      handoff: change => changes.push(change),
    });
    await dom.waitFor(() => changes.length, 300);
    assert.equal(changes[0].mode, "native");
    assert.equal(changes[0].peer.token, "APP");
    assert.deepEqual(calls, [[origin + "/api/health", null], [origin + "/api/device", "Bearer APP"]]);
    assert.equal(dom.document.querySelector(".start-switch"), null, "no tap required");
  } finally {
    if (typeof stop === "function") stop(); else clearInterval(stop);
    await dom.close();
  }
});

async function fixture(mode = "browser", { app = true } = {}) {
  const dom = await startDom({ url: origin });
  // The synthetic running browser node represents a complete persisted owner
  // identity, just as recovery requires before constructing a real node.
  saveBrowserState(savedState());
  const oldEventTarget = globalThis.EventTarget;
  globalThis.EventTarget = dom.window.EventTarget;
  const traffic = [], changes = [], sockets = [];
  const network = { native: true, browser: true, public: false, instance: "i1", candidate: structuredClone(device), writesFail: false };
  const answer = async (route, input, init = {}) => {
    const url = String(input), token = new Headers(init.headers).get("Authorization");
    traffic.push({ route, url, token, method: init.method || "GET" });
    if (!network[route]) throw TypeError("private route unavailable");
    if (network.writesFail && init.method === "POST") throw TypeError("write answer was lost");
    if (url.endsWith("/api/health") && network.pendingHealth) await network.pendingHealth;
    if (url.endsWith("/api/health") && network.healthStatus) return Response.json({}, { status: network.healthStatus });
    if (url.endsWith("/api/health")) return Response.json({ product: "Reach", instance: network.instance });
    if (network.pendingDevice) await network.pendingDevice;
    if (network[route + "Status"]) return Response.json({}, { status: network[route + "Status"] });
    if (token !== `Bearer ${route === "browser" ? "BROWSER" : "APP"}`) return Response.json({}, { status: 401 });
    return Response.json(network.candidate);
  };
  dom.window.fetch = (input, init) => answer("native", input, init);
  dom.window.WebSocket = class {
    sent = [];
    constructor(url) { this.url = String(url); sockets.push(this); }
    send(data) { this.sent.push(data); }
    close(code) { this.closed = code; }
  };
  const node = {
    fetch(request) {
      let done = false;
      return {
        abort() {},
        response: answer("browser", request.url, { ...request, headers: Array.from({ length: request.headers.length / 2 }, (_, i) => request.headers.slice(i * 2, i * 2 + 2)) }).then(async response => {
          const bytes = new Uint8Array(await response.arrayBuffer());
          return { status: response.status, statusText: "OK", headers: [], read: async () => done ? null : (done = true, bytes), cancel() {} };
        }),
      };
    },
    websocket(url, cb) { const socket = { url, cb, sent: [], send(data) { this.sent.push(data); }, close(code) { this.closed = code; }, buffered() { return 0; } }; sockets.push(socket); return socket; },
  };
  const transport = await dom.load("/src/tailnet-transport.ts");
  transport.installTailnet(node, "t.ts.net", mode);
  if (mode === "browser") dom.document.documentElement.dataset.connection = "browser";
  let current = { peer: peer(mode === "native" ? "APP" : "BROWSER"), device: structuredClone(device) };
  let selected = current.peer;
  const { createPrivateRecovery } = await dom.load("/src/app-watch.ts");
  // app: false is an owner who never had the Tailscale app (in-page node only).
  const saved = { native: app ? [peer("APP")] : [], browser: [peer("BROWSER")] };
  const { activateFunnelTransport } = await dom.load("/src/device-transport.ts");
  const options = {
    current: () => current,
    selected: () => selected,
    peers: way => saved[way],
    nativeFetch: (input, init) => answer("native", input, init),
    browser: async () => ({ node, fetch: (input, init) => answer("browser", input, init) }),
    funnel: { fetch: (input, init) => answer("public", input, init), activate: url => activateFunnelTransport(url, "funnel") },
    handoff(change) { changes.push(change); current = { peer: change.peer, device: change.device }; },
  };
  const recovery = createPrivateRecovery(config, options);
  return { dom, transport, recovery, traffic, changes, network, saved, sockets, node, options,
    current: () => current, setCurrent: value => { current = value; }, setSelected: value => { selected = value; },
    close: async () => { recovery.stop(); globalThis.EventTarget = oldEventTarget; await dom.close(); },
  };
}

for (const route of ["outage", "fresh-page"]) for (const approval of ["new-unbound", "bound-current", "bound-other", "legacy-complete"]) test(`${route} recovery checks saved browser identity provenance for ${approval}`, async () => {
  const f = await fixture("native");
  try {
    const { browserApprovalIdentity } = await f.dom.load("/src/browser-node.ts");
    if (approval === "new-unbound" || approval === "bound-current") localStorage.setItem("reach.browser.identity-lineage", "setup-v1");
    if (approval === "bound-current") f.saved.browser[0].browserIdentity = await browserApprovalIdentity().binding();
    if (approval === "bound-other") f.saved.browser[0].browserIdentity = "f".repeat(64);
    const before = JSON.stringify(f.saved);
    f.network.native = false;
    if (route === "fresh-page") f.setCurrent(null);
    await f.recovery.check();
    if (approval === "new-unbound" || approval === "bound-other") {
      assert.equal(f.traffic.filter(call => call.route === "browser" && call.token).length, 0,
        "an old token must never be probed through an unrelated newly persisted browser identity");
      assert.equal(f.changes.length, 0);
      assert.equal(f.transport.privateWay(), "native");
    } else {
      assert.deepEqual(f.changes.map(change => change.mode), ["browser"]);
      assert.equal(f.current().peer.token, "BROWSER");
      assert.ok(f.traffic.some(call => call.route === "browser" && call.token === "Bearer BROWSER"));
      f.network.native = true;
      await f.recovery.check();
      assert.equal(f.current().peer.token, "APP", "the preferred native path still returns automatically");
    }
    assert.equal(JSON.stringify(f.saved), before, "eligibility reads cannot delete or relabel unrelated approvals");
    assert.ok(f.traffic.every(call => call.method === "GET"), "provenance checks never create or replay actions");
  } finally { await f.close(); }
});

for (const route of ["outage", "fresh-page"]) test(`${route} recovery rechecks cancellation, selection and saved binding after asynchronous identity hashing`, async t => {
  for (const changed of ["selection", "approval", "binding", "stop"]) {
    const f = await fixture("native");
    const digest = crypto.subtle.digest;
    let release, checking, entered = false;
    const held = new Promise(resolve => { release = resolve; });
    try {
      const { browserApprovalIdentity } = await f.dom.load("/src/browser-node.ts");
      localStorage.setItem("reach.browser.identity-lineage", "setup-v1");
      f.saved.browser[0].browserIdentity = await browserApprovalIdentity().binding();
      t.mock.method(crypto.subtle, "digest", async function (...args) {
        entered = true;
        await held;
        return Reflect.apply(digest, this, args);
      });
      f.network.native = false;
      if (route === "fresh-page") f.setCurrent(null);
      checking = f.recovery.check();
      await f.dom.waitFor(() => entered, 300);
      if (changed === "selection") f.setSelected(peer("OTHER"));
      if (changed === "approval") f.saved.browser = [];
      if (changed === "binding") f.saved.browser = [{ ...f.saved.browser[0], browserIdentity: "f".repeat(64) }];
      if (changed === "stop") f.recovery.stop();
      release();
      await checking;
      assert.equal(f.traffic.filter(call => call.route === "browser" && call.token).length, 0,
        `${changed} while hashing must cancel credential dispatch`);
      assert.equal(f.changes.length, 0);
    } finally {
      release();
      await checking?.catch(() => {});
      t.mock.restoreAll();
      await f.close();
    }
  }
});

const mobiles = [
  ["iPhone", "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1"],
  ["iPad", "Mozilla/5.0 (iPad; CPU OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1"],
  ["iPad desktop Safari", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1"],
  ["Android", "Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 Chrome/142.0 Mobile Safari/537.36"],
];
for (const [mobile, userAgent] of mobiles) test(`${mobile} mocked private handoff: native loss uses its approved browser device and automatically returns`, async () => {
  const f = await fixture("native");
  Object.defineProperty(f.dom.window.navigator, "userAgent", { configurable: true, value: userAgent });
  if (mobile.startsWith("iPad")) {
    Object.defineProperty(f.dom.window.navigator, "platform", { configurable: true, value: "MacIntel" });
    Object.defineProperty(f.dom.window.navigator, "maxTouchPoints", { configurable: true, value: 5 });
  }
  try {
    await f.recovery.check();
    assert.equal(f.changes.length, 0, "healthy native route remains preferred");
    f.network.native = false;
    await f.recovery.check();
    assert.equal(f.current().peer.token, "BROWSER");
    assert.equal(f.transport.tailnetBrowser(), true);
    f.network.native = true;
    await f.recovery.check();
    assert.equal(f.current().peer.token, "APP");
    assert.equal(f.transport.tailnetBrowser(), false);
    assert.deepEqual(f.changes.map(change => change.mode), ["browser", "native"]);
    assert.ok(f.traffic.filter(call => call.token).every(call => call.token === `Bearer ${call.route === "browser" ? "BROWSER" : "APP"}`), "each mode uses only its own approved credential");
  } finally { await f.close(); }
});

test("a queued resume cannot undo a browser handoff while native health is still unavailable", async () => {
  const f = await fixture("native");
  try {
    // The health endpoint is unavailable but the native device endpoint
    // answers. A second online event arrives during the first probe.
    f.network.healthStatus = 503;
    const checking = f.recovery.check();
    void f.recovery.resume();
    await checking;
    await f.recovery.check();
    assert.deepEqual(f.changes.map(change => change.mode), ["browser"]);
    assert.equal(f.current().peer.token, "BROWSER");
    assert.ok(!f.traffic.some(call => call.route === "native" && call.token),
      "an unhealthy native route must not receive the saved device credential");
    f.network.healthStatus = undefined;
    await f.recovery.resume();
    assert.deepEqual(f.changes.map(change => change.mode), ["browser", "native"]);
    assert.equal(f.current().peer.token, "APP");
  } finally { await f.close(); }
});

for (const change of ["approval removed", "selection changed", "watcher stopped"]) test(`a held native health reply cannot send a credential after ${change}`, async () => {
  const f = await fixture("native");
  const pending = Promise.withResolvers();
  try {
    f.network.native = false;
    await f.recovery.check();
    assert.equal(f.transport.privateWay(), "browser");
    f.traffic.length = 0;
    f.network.native = true;
    f.network.pendingHealth = pending.promise;
    const checking = f.recovery.check();
    await f.dom.waitFor(() => f.traffic.some(call => call.route === "native" && call.url.endsWith("/api/health")));
    if (change === "approval removed") f.saved.native.length = 0;
    if (change === "selection changed") f.setSelected({ ...f.current().peer, ownerGrant: "different" });
    if (change === "watcher stopped") f.recovery.stop();
    pending.resolve();
    await checking;
    assert.equal(f.traffic.some(call => call.token), false);
    assert.deepEqual(f.changes.map(c => c.mode), ["browser"]);
  } finally { pending.resolve(); await f.close(); }
});

for (const status of [401, 403, 423, 429, 500]) test(`a running native health ${status} does not select an alternate identity`, async () => {
  const f = await fixture("native");
  try {
    f.network.healthStatus = status;
    await f.recovery.check();
    assert.equal(f.changes.length, 0);
    assert.equal(f.transport.privateWay(), "native");
    assert.equal(f.traffic.filter(call => call.route === "browser").length, 0);
  } finally { await f.close(); }
});

test("owner recovery does not bootstrap invitation, agent or non-tailnet public pages", async () => {
  for (const url of [origin + "/guest", origin + "/guest/", origin + "/agent", origin + "/agent-browser", "https://reach.example/files/smoke-deep-link"]) {
    const dom = await startDom({ url });
    const traffic = [];
    dom.window.fetch = async input => { traffic.push(String(input)); return Response.json(config); };
    let stop;
    try {
      const { watchPrivateRecovery } = await dom.load("/src/app-watch.ts");
      stop = watchPrivateRecovery({ current: () => ({ peer: peer("APP"), device }), handoff() { assert.fail("this context must retain its own identity handling"); } });
      dom.window.dispatchEvent(new dom.window.Event("online"));
      dom.document.dispatchEvent(new dom.window.Event("visibilitychange"));
      assert.deepEqual(traffic, [], `${url} cannot probe saved owner alternates`);
    } finally { stop?.(); await dom.close(); }
  }
});

test("a stalled metadata fetch or body cannot block the recovery watcher after wake", async () => {
  const dom = await startDom({ url: config.origin });
  const pending = Promise.withResolvers();
  const metadata = [];
  let stop, checked = false;
  dom.window.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/reach-start.json")) {
      metadata.push({ url, signal: init.signal, credentials: init.credentials });
      // Simulate a suspended transport that ignores both abort signals.
      if (metadata.length === 1) return pending.promise;
      if (metadata.length === 2) return { ok: true, json: () => pending.promise };
      return Response.json(config);
    }
    if (url.endsWith("/api/health")) checked = true;
    return Response.json({ product: "Reach" });
  };
  try {
    const { watchPrivateRecovery } = await dom.load("/src/app-watch.ts");
    stop = watchPrivateRecovery({ current: () => ({ peer: peer("APP"), device }), handoff() { assert.fail("unexpected handoff"); } });
    await dom.waitFor(() => metadata.length === 1);
    dom.window.dispatchEvent(new dom.window.Event("online"));
    await dom.waitFor(() => checked && metadata.length >= 3, 6500);
    assert.ok(metadata[0].signal.aborted && metadata[1].signal.aborted);
    assert.equal(metadata[1].url, origin + "/reach-start.json");
    assert.equal(metadata[1].credentials, "omit");
  } finally { stop?.(); pending.resolve(null); await dom.close(); }
});

test("a transient private bootstrap metadata failure is retried on wake without changing the mounted owner", async () => {
  const dom = await startDom({ url: origin });
  let metadata = 0, stop;
  const traffic = [];
  dom.window.fetch = async input => {
    const url = String(input);
    traffic.push(url);
    if (url.endsWith("/reach-start.json")) {
      metadata++;
      if (metadata === 1) throw TypeError("temporary metadata connection loss");
      return Response.json(config);
    }
    return Response.json({ product: "Reach" });
  };
  try {
    const { watchPrivateRecovery } = await dom.load("/src/app-watch.ts");
    stop = watchPrivateRecovery({ current: () => ({ peer: peer("APP"), device }), handoff() { assert.fail("working owner must stay mounted"); } });
    await dom.waitFor(() => metadata === 1);
    await dom.waitFor(() => true);
    dom.window.dispatchEvent(new dom.window.Event("online"));
    await dom.waitFor(() => metadata === 2, 300);
    await dom.waitFor(() => traffic.some(url => url.endsWith("/api/health")));
    stop();
    dom.window.dispatchEvent(new dom.window.Event("online"));
    assert.equal(metadata, 2, "stopped recovery cannot restart bootstrap");
  } finally { stop?.(); await dom.close(); }
});

test("an asset fetch failure before any standby node exists can recover without login or duplicate nodes", async () => {
  const dom = await startDom({ url: origin });
  const originalInstantiate = WebAssembly.instantiateStreaming;
  let attempts = 0, registrations = 0, starts = 0, state = "Running";
  try {
    saveBrowserState(savedState());
    const { existingBrowserNode } = await dom.load("/src/browser-node.ts");
    const append = dom.document.head.append.bind(dom.document.head);
    dom.document.head.append = (...nodes) => {
      append(...nodes);
      for (const script of nodes) if (script.tagName === "SCRIPT") queueMicrotask(() => script.onload());
    };
    globalThis.Go = class { importObject = {}; run() { return new Promise(() => {}); } };
    WebAssembly.instantiateStreaming = async () => {
      if (++attempts === 1) throw TypeError("WASM asset connection loss");
      return { instance: {} };
    };
    const node = { start(cb) { starts++; cb.state(state); }, status: () => ({ self: { state } }), login() { assert.fail("no login"); } };
    globalThis.reachTailnet = () => { registrations++; return node; };
    const readyConfig = { ...config, tailnet: { wasm: "client.wasm", exec: "exec.js" } };
    assert.equal(await existingBrowserNode(readyConfig), null);
    assert.equal(registrations, 0);
    assert.equal(await existingBrowserNode(readyConfig), node);
    assert.equal(await existingBrowserNode(readyConfig), node);
    assert.equal(attempts, 2);
    assert.equal(registrations, 1);
    assert.equal(starts, 1);
    state = "NeedsLogin";
    assert.equal(await existingBrowserNode(readyConfig), null, "an earlier Running result cannot cache expired authorization");
    state = "Running";
    assert.equal(await existingBrowserNode(readyConfig), node);
    assert.equal(registrations, 1);
    assert.equal(starts, 1);
  } finally {
    WebAssembly.instantiateStreaming = originalInstantiate;
    delete globalThis.Go;
    delete globalThis.reachTailnet;
    await dom.close();
  }
});

for (const boundary of ["loader", "WASM"]) for (const mutation of ["clear", "replace"]) test(`standby profile ${mutation} during ${boundary} loading cannot start a fresh identity or resurrect storage`, async () => {
  const dom = await startDom({ url: origin });
  const originalInstantiate = WebAssembly.instantiateStreaming;
  const initial = { ...savedState(), extra: hex("existing preference") };
  const replacement = {
    _machinekey: hex(`privkey:${"3".repeat(64)}`),
    "_current-profile": hex("profile-replacement"),
    _profiles: hex({ replacement: { ID: "replacement", Key: "profile-replacement", NodeID: "n-replacement" } }),
    "profile-replacement": hex({ Config: { PrivateNodeKey: `privkey:${"4".repeat(64)}`, NodeID: "n-replacement" } }),
  };
  let script, releaseWasm, heldWasm = false, runs = 0, starts = 0;
  const registrations = [];
  const node = { start(cb) { starts++; cb.state("Running"); }, status: () => ({ self: { state: "Running" } }), login() { assert.fail("recovery must not log in"); } };
  try {
    saveBrowserState(initial);
    localStorage.setItem("reach.guest:private-guest-state", "separate-guest-value");
    const append = dom.document.head.append.bind(dom.document.head);
    dom.document.head.append = (...nodes) => { append(...nodes); script = nodes.find(node => node.tagName === "SCRIPT"); };
    globalThis.Go = class { importObject = {}; run() { runs++; return new Promise(() => {}); } };
    WebAssembly.instantiateStreaming = async () => {
      if (boundary === "WASM" && !heldWasm) {
        heldWasm = true;
        return new Promise(resolve => { releaseWasm = resolve; });
      }
      return { instance: {} };
    };
    globalThis.reachTailnet = configuration => { registrations.push(configuration); return node; };
    const { existingBrowserNode } = await dom.load("/src/browser-node.ts");
    const readyConfig = { ...config, tailnet: { wasm: "client.wasm", exec: "exec.js" } };
    const starting = existingBrowserNode(readyConfig);
    assert.ok(script, "startup waits at the loader with the original profile validated");
    if (boundary === "WASM") {
      script.onload();
      await dom.waitFor(() => releaseWasm);
    }
    const changed = mutation === "clear" ? {} : replacement;
    saveBrowserState(changed);
    if (boundary === "loader") script.onload();
    else releaseWasm({ instance: {} });
    assert.equal(await starting, null);
    assert.equal(registrations.length, 0, "stop before constructing another identity");
    assert.equal(runs, 0, "the changed profile cannot start a Go runtime");
    assert.deepEqual(Object.fromEntries(Object.keys(localStorage).filter(key => key.startsWith("reach.tailnet:")).map(key => [key.slice("reach.tailnet:".length), localStorage.getItem(key)])), changed);
    saveBrowserState(initial);
    assert.equal(await existingBrowserNode(readyConfig), node, "a later complete approval may retry rejected preload");
    assert.equal(registrations.length, 1);
    assert.equal(starts, 1);
    const store = registrations[0].stateStorage;
    for (const [key, value] of Object.entries(initial)) assert.equal(store.getState(key), value);
    assert.equal(store.getState("private-guest-state"), "", "owner snapshot never borrows guest state");
    const updated = hex({ Config: { PrivateNodeKey: `privkey:${"2".repeat(64)}`, NodeID: "n-fixture", Hostname: "updated-by-runtime" } });
    store.setState("profile-fixture", updated);
    const profiles = hex({ fixture: { ID: "fixture", Key: "profile-fixture", NodeID: "n-fixture", Name: "runtime update" } });
    store.setState("_profiles", profiles);
    store.setState("_current-profile", initial["_current-profile"]);
    store.setState("new-runtime-preference", hex("new preference"));
    assert.equal(store.getState("profile-fixture"), updated);
    assert.equal(localStorage.getItem("reach.tailnet:profile-fixture"), updated);
    assert.equal(store.getState("_profiles"), profiles);
    assert.equal(localStorage.getItem("reach.tailnet:_profiles"), profiles);
    assert.equal(localStorage.getItem("reach.tailnet:_current-profile"), initial["_current-profile"]);
    assert.equal(store.getState("new-runtime-preference"), hex("new preference"));
    assert.equal(localStorage.getItem("reach.tailnet:new-runtime-preference"), hex("new preference"));
    saveBrowserState(changed);
    assert.equal(store.getState("_machinekey"), initial._machinekey, "constructed node keeps the identity it validated");
    store.setState("_current-profile", initial["_current-profile"]);
    store.setState("profile-fixture", updated);
    assert.deepEqual(Object.fromEntries(Object.keys(localStorage).filter(key => key.startsWith("reach.tailnet:")).map(key => [key.slice("reach.tailnet:".length), localStorage.getItem(key)])), changed, "runtime writes cannot resurrect or overwrite state another tab cleared/replaced");
    assert.equal(localStorage.getItem("reach.guest:private-guest-state"), "separate-guest-value");
    assert.equal(registrations.length, 1);
    assert.equal(starts, 1);
  } finally {
    WebAssembly.instantiateStreaming = originalInstantiate;
    delete globalThis.Go;
    delete globalThis.reachTailnet;
    await dom.close();
  }
});

test("cancelled standby preload also observes a rejected prefetched WASM asset", async () => {
  let rejectAsset, first = true, script;
  const failedAsset = new Promise((resolve, reject) => { rejectAsset = reject; });
  const dom = await startDom({ url: origin, routes: { "/tailnet/client.wasm": () => {
    if (first) { first = false; return failedAsset; }
    return Response.json({});
  } } });
  const originalInstantiate = WebAssembly.instantiateStreaming;
  let starts = 0;
  const node = { start(cb) { starts++; cb.state("Running"); }, status: () => ({ self: { state: "Running" } }), login() { assert.fail("no login"); } };
  try {
    saveBrowserState(savedState());
    const append = dom.document.head.append.bind(dom.document.head);
    dom.document.head.append = (...nodes) => { append(...nodes); script = nodes.find(node => node.tagName === "SCRIPT"); };
    globalThis.Go = class { importObject = {}; run() { return new Promise(() => {}); } };
    WebAssembly.instantiateStreaming = async wasm => { await wasm; return { instance: {} }; };
    globalThis.reachTailnet = () => node;
    const { existingBrowserNode } = await dom.load("/src/browser-node.ts");
    const readyConfig = { ...config, tailnet: { wasm: "client.wasm", exec: "exec.js" } };
    const starting = existingBrowserNode(readyConfig);
    saveBrowserState({});
    rejectAsset(TypeError("WASM fetch lost while the profile was cleared"));
    script.onload();
    assert.equal(await starting, null);
    assert.equal(starts, 0);
    saveBrowserState(savedState());
    assert.equal(await existingBrowserNode(readyConfig), node);
    assert.equal(starts, 1);
  } finally {
    WebAssembly.instantiateStreaming = originalInstantiate;
    delete globalThis.Go;
    delete globalThis.reachTailnet;
    await dom.close();
  }
});

for (const stalled of ["loader", "WASM fetch"]) test(`a stalled ${stalled} recovers without duplicate nodes on modeled WebKit without throwIfAborted`, async t => {
  let releaseFetch, reached, firstAsset = true, firstScript = true;
  const fetchWait = new Promise(resolve => { releaseFetch = resolve; });
  const boundary = new Promise(resolve => { reached = resolve; });
  const dom = await startDom({ url: origin, routes: { "/tailnet/client.wasm": () => {
    if (stalled === "WASM fetch" && firstAsset) { firstAsset = false; return fetchWait; }
    return Response.json({});
  } } });
  const originalInstantiate = WebAssembly.instantiateStreaming;
  const throwIfAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "throwIfAborted");
  const abortReason = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "reason");
  const scripts = [], changes = [], traffic = [];
  let nativeOn = false, current = { peer: peer("APP"), device }, checking, recovery, registrations = 0, runs = 0;
  try {
    Object.defineProperty(AbortSignal.prototype, "throwIfAborted", { configurable: true, value: undefined });
    Object.defineProperty(AbortSignal.prototype, "reason", { configurable: true, get: () => undefined });
    saveBrowserState(savedState());
    const append = dom.document.head.append.bind(dom.document.head);
    dom.document.head.append = (...nodes) => {
      append(...nodes);
      for (const script of nodes) if (script.tagName === "SCRIPT") {
        scripts.push(script);
        if (stalled === "loader" && firstScript) { firstScript = false; reached(); }
        else queueMicrotask(() => script.onload?.());
      }
    };
    dom.window.fetch = globalThis.fetch;
    dom.window.WebSocket = class { send() {} close() {} };
    globalThis.Go = class { importObject = {}; run() { runs++; return new Promise(() => {}); } };
    WebAssembly.instantiateStreaming = async wasm => {
      if (stalled === "WASM fetch" && firstAsset === false && registrations === 0) reached();
      await wasm;
      return { instance: {} };
    };
    const browserFetch = async (input, init = {}) => {
      traffic.push({ route: "browser", path: new URL(String(input)).pathname, token: new Headers(init.headers).get("Authorization") });
      return Response.json(device);
    };
    const node = {
      start(cb) { cb.state("Running"); }, status: () => ({ self: { state: "Running" } }), wake() {},
      login() { assert.fail("recovery cannot enroll/log in a new identity"); },
      fetch() { assert.fail("the deterministic probe supplies its browser fetch directly"); }, websocket() {},
    };
    globalThis.reachTailnet = () => { registrations++; return node; };
    const { existingBrowserNode, createBrowserNode } = await dom.load("/src/browser-node.ts");
    const { createPrivateRecovery } = await dom.load("/src/app-watch.ts");
    const { privateWay } = await dom.load("/src/tailnet-transport.ts");
    const readyConfig = { ...config, tailnet: { wasm: "client.wasm", exec: "exec.js" } };
    recovery = createPrivateRecovery(readyConfig, {
      current: () => current,
      peers: route => [peer(route === "native" ? "APP" : "BROWSER")],
      nativeFetch: async (input, init = {}) => {
        const path = new URL(String(input)).pathname;
        traffic.push({ route: "native", path, token: new Headers(init.headers).get("Authorization") });
        if (!nativeOn) throw TypeError("OS route unavailable");
        return Response.json(path === "/api/health" ? { product: "Reach" } : device);
      },
      browser: async () => { const restored = await existingBrowserNode(readyConfig); return restored ? { node: restored, fetch: browserFetch } : null; },
      handoff(change) { changes.push(change); current = { peer: change.peer, device: change.device }; },
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    checking = recovery.check();
    assert.equal(await Promise.race([boundary.then(() => true), checking.then(() => false)]), true, "preload must reach its asset phase rather than fail on an unsupported AbortSignal method");
    assert.equal(recovery.check(), checking, "one pending check while preload is in progress");
    nativeOn = true;
    t.mock.timers.tick(8000);
    const completed = await Promise.race([checking.then(() => true), new Promise(resolve => setImmediate(() => resolve(false)))]);
    assert.equal(completed, true, "bounded preload releases the serialized recovery check");
    assert.equal(registrations, 0);
    assert.equal(runs, 0);
    await recovery.check();
    assert.equal(traffic.filter(call => call.route === "native" && call.path === "/api/health").length, 2, "native return is checked after the bounded preload");
    assert.equal(current.peer.token, "APP");
    nativeOn = false;
    await recovery.check();
    assert.equal(current.peer.token, "BROWSER", "a later attempt can retry the assets and use its own approval");
    assert.equal(registrations, 1);
    assert.equal(runs, 1);
    releaseFetch(Response.json({}));
    scripts[0].onload?.();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(registrations, 1, "the cancelled loader/fetch cannot start a second node when it eventually completes");
    nativeOn = true;
    await recovery.check();
    assert.equal(privateWay(), "native");
    assert.equal(current.peer.token, "APP");
    assert.deepEqual(changes.map(change => change.mode), ["browser", "native"]);
    assert.ok(traffic.filter(call => call.token).every(call => call.token === `Bearer ${call.route === "browser" ? "BROWSER" : "APP"}`));
    const cancelled = new AbortController();
    cancelled.abort();
    await assert.rejects(createBrowserNode(readyConfig, { signal: cancelled.signal }), error => error?.name === "AbortError");
    assert.equal(registrations, 1, "an already aborted signal without reason cannot construct another identity");
  } finally {
    recovery?.stop();
    releaseFetch(Response.json({}));
    for (const script of scripts) script.onload?.();
    await checking?.catch(() => {});
    t.mock.timers.reset();
    if (throwIfAborted) Object.defineProperty(AbortSignal.prototype, "throwIfAborted", throwIfAborted);
    else delete AbortSignal.prototype.throwIfAborted;
    if (abortReason) Object.defineProperty(AbortSignal.prototype, "reason", abortReason);
    else delete AbortSignal.prototype.reason;
    WebAssembly.instantiateStreaming = originalInstantiate;
    delete globalThis.Go;
    delete globalThis.reachTailnet;
    await dom.close();
  }
});

for (const refused of ["native-guest", "native-restricted", "browser-401", "browser-403", "browser-guest", "browser-wrong-id", "browser-wrong-computer", "guest-tab", "funnel-tab"]) test(`boot restoration cannot borrow owner rights for ${refused}`, async () => {
  const f = await fixture("native");
  try {
    f.setCurrent(null);
    if (refused === "native-guest") f.network.candidate.access.kind = "guest";
    else if (refused === "native-restricted") f.network.candidate.access.scopes = ["files"];
    else {
      f.saved.native.length = 0;
      if (refused.startsWith("browser-4")) f.network.browserStatus = Number(refused.slice(-3));
      if (refused === "browser-guest") f.network.candidate.access.kind = "guest";
      if (refused === "browser-wrong-id") f.network.candidate.id = "another-id";
      if (refused === "browser-wrong-computer") f.network.candidate.computerId = "another-computer";
      if (refused === "guest-tab") (await f.dom.load("/src/api.ts")).setGuestPeers([]);
      if (refused === "funnel-tab") f.setSelected({ ...peer("INVITATION"), transport: "funnel" });
    }
    await f.recovery.check();
    assert.equal(f.changes.length, 0);
    assert.equal(f.transport.privateWay(), "native");
    if (refused.startsWith("native-") || refused.endsWith("-tab")) assert.equal(f.traffic.filter(call => call.route === "browser").length, 0);
  } finally {
    (await f.dom.load("/src/api.ts")).setGuestPeers(undefined);
    await f.close();
  }
});

for (const nativeApproval of ["missing", 401, 403]) test(`a fresh private page restores its approved browser owner when native approval is ${nativeApproval}`, async () => {
  const dom = await startDom({ url: origin, fakes: { "src/browser-node.ts": "test/dom/fakes/private-recovery-node.mjs" } });
  const oldFetch = globalThis.fetch, oldSocket = globalThis.WebSocket;
  const traffic = [];
  const serve = async (route, input, init = {}) => {
    const path = new URL(String(input), origin).pathname, token = new Headers(init.headers).get("Authorization");
    traffic.push({ route, path, token, method: init.method || "GET" });
    if (path === "/reach-start.json") return Response.json({ ...config, tailnet: { wasm: "fixture.wasm", exec: "fixture.js" } });
    if (path === "/api/health") return Response.json({ product: "Reach", instance: "new-runtime" });
    if (path === "/api/device") return route === "native" ? Response.json({}, { status: nativeApproval === "missing" ? 401 : nativeApproval }) : Response.json(device);
    if (["/api/terminals", "/api/chats", "/api/handoffs"].includes(path)) return Response.json([]);
    return Response.json({ sessions: [], agents: [], activities: [], shortcuts: [], access: [], models: [], modes: [], commands: [] });
  };
  dom.window.fetch = (input, init) => serve("native", input, init);
  globalThis.fetch = (input, init) => dom.window.fetch(input, init);
  class Socket { static OPEN = 1; readyState = 1; send() {} close() { this.readyState = 3; } }
  dom.window.WebSocket = globalThis.WebSocket = Socket;
  globalThis.__reachPrivateRecoveryNode = {
    wake() {},
    fetch(request) {
      let done = false;
      return { abort() {}, response: serve("browser", request.url, { ...request, headers: Array.from({ length: request.headers.length / 2 }, (_, i) => request.headers.slice(i * 2, i * 2 + 2)) }).then(async response => {
        const bytes = new Uint8Array(await response.arrayBuffer());
        return { status: response.status, statusText: "OK", headers: [], read: async () => done ? null : (done = true, bytes), cancel() {} };
      }) };
    },
    websocket() { return { send() {}, close() {}, buffered: () => 0 }; },
  };
  localStorage.setItem("reach.ways", "1");
  if (nativeApproval !== "missing") localStorage.setItem("reach.devices", JSON.stringify([peer("APP")]));
  localStorage.setItem("reach.browser.devices", JSON.stringify([peer("BROWSER")]));
  saveBrowserState(savedState());
  let view, restoredBeforeUnmount = false;
  try {
    const { default: App } = await dom.load("/src/App.tsx");
    view = await dom.render(dom.React.createElement(App));
    const dispose = view.unmount;
    view.unmount = async () => {
      const installed = globalThis.WebSocket;
      restoredBeforeUnmount ||= installed !== Socket;
      // Fence the cleanup too: a failing isolation assertion must never
      // let a React effect reach Node's real networking implementation.
      globalThis.WebSocket = Socket;
      try { await dispose(); } finally { globalThis.WebSocket = installed; }
    };
    await dom.waitFor(() => dom.document.documentElement.dataset.connection === "browser" && dom.document.querySelector(".home-live"), 1000);
    assert.ok(traffic.some(call => call.route === "browser" && call.path === "/api/health" && !call.token));
    assert.ok(traffic.some(call => call.route === "browser" && call.path === "/api/device" && call.token === "Bearer BROWSER"));
    assert.ok(traffic.every(call => call.method === "GET" || call.path === "/api/device/door-key"), "restoration only reads; the mounted app may request its existing public asset door key");
    assert.ok(traffic.filter(call => call.path === "/api/device/door-key").length <= 1);
    assert.ok(traffic.filter(call => call.token).every(call => call.token === `Bearer ${call.route === "browser" ? "BROWSER" : "APP"}`));
    assert.equal(localStorage.getItem("reach.devices"), nativeApproval === "missing" ? null : JSON.stringify([peer("APP")]));
    assert.deepEqual(dom.errors, []);
  } finally {
    // Passive effects can still run while React unmounts. Keep every
    // transport fake installed until its workspace has been disposed.
    await view?.unmount();
    globalThis.fetch = oldFetch;
    globalThis.WebSocket = oldSocket;
    delete globalThis.__reachPrivateRecoveryNode;
    await dom.close();
    assert.equal(restoredBeforeUnmount, false, "the private transport fixture must remain installed until React is unmounted");
  }
});

test("private workspace continuity is in memory only and cannot persist an old credential or survive reload", async () => {
  const dom = await startDom({ url: origin });
  try {
    const api = await dom.load("/src/api.ts");
    for (const route of ["native", "browser"]) {
      if (route === "browser") dom.document.documentElement.dataset.connection = "browser";
      else delete dom.document.documentElement.dataset.connection;
      const saved = { ...peer("CURRENT"), workspaceKey: '["previous-private-credential"]' };
      api.savePeers([saved]);
      const raw = localStorage.getItem(api.peersKey());
      assert.equal(raw.includes("previous-private-credential"), false);
      assert.deepEqual(JSON.parse(raw), [peer("CURRENT")]);
      localStorage.setItem(api.peersKey(), JSON.stringify([saved]));
      assert.deepEqual(api.readPrivatePeers(route), [peer("CURRENT")], "old/malformed saved continuity labels cannot suppress credential replacement on reload");
      assert.deepEqual(api.readPeers(), [peer("CURRENT")]);
    }
  } finally { await dom.close(); }
});

test("held browser peers stay on their browser identity after upgrade; stale socket auth never crosses to native", async () => {
  const f = await fixture();
  try {
    await f.recovery.check();
    assert.equal(f.transport.privateWay(), "native");
    assert.equal(f.transport.peerUsesBrowserTailnet(peer("BROWSER")), true);
    assert.equal(f.transport.peerUsesBrowserTailnet(peer("APP")), false);
    await f.dom.window.fetch(origin + "/api/files", { headers: { Authorization: "Bearer BROWSER" } });
    assert.equal(f.traffic.at(-1).route, "browser");
    const socket = new f.dom.window.WebSocket(origin.replace("https:", "wss:") + "/ws/presence");
    socket.send(JSON.stringify({ type: "auth", token: "BROWSER" }));
    assert.deepEqual(socket.sent, []);
    assert.equal(socket.closed, 4000);
    const allowed = new f.dom.window.WebSocket(origin.replace("https:", "wss:") + "/ws/presence");
    allowed.send(JSON.stringify({ type: "auth", token: "APP" }));
    assert.deepEqual(allowed.sent, [JSON.stringify({ type: "auth", token: "APP" })]);
    await assert.rejects(async () => f.dom.window.fetch("https://other.t.ts.net/api/files", { headers: { Authorization: "Bearer BROWSER" } }), /another computer/);
  } finally { await f.close(); }
});

test("a changed Reach runtime instance does not block return to the same authenticated computer", async () => {
  const f = await fixture("native");
  try {
    f.network.native = false;
    await f.recovery.check();
    f.network.native = true;
    f.network.instance = "new-runtime-after-restart";
    await f.recovery.check();
    assert.equal(f.current().peer.token, "APP");
    assert.equal(f.current().device.computerId, "computer-1");
  } finally { await f.close(); }
});

test("held native peers never send their token through the browser node after native loss, and an unknown write is not replayed", async () => {
  const f = await fixture("native");
  try {
    f.network.writesFail = true;
    await assert.rejects(f.dom.window.fetch(origin + "/api/tasks", { method: "POST", headers: { Authorization: "Bearer APP" }, body: "{}" }), /answer was lost/);
    f.network.native = false;
    await f.recovery.check();
    await assert.rejects(f.dom.window.fetch(origin + "/api/files", { headers: { Authorization: "Bearer APP" } }), /unavailable/);
    assert.equal(f.traffic.at(-1).route, "native");
    assert.equal(f.traffic.filter(call => call.method === "POST").length, 1, "recovery never retries an action");
    assert.equal(f.transport.peerUsesBrowserTailnet(peer("BROWSER")), true);
    assert.equal(f.transport.peerUsesBrowserTailnet(peer("APP")), false);
    const stale = new f.dom.window.WebSocket(origin.replace("https:", "wss:") + "/ws/presence");
    const wire = f.sockets.at(-1);
    wire.cb.open("");
    stale.send(JSON.stringify({ type: "auth", token: "APP" }));
    assert.deepEqual(wire.sent, [], "native credential cannot enter the browser socket");
    assert.equal(wire.closed, 4000);
    const allowed = new f.dom.window.WebSocket(origin.replace("https:", "wss:") + "/ws/presence");
    const browserWire = f.sockets.at(-1);
    browserWire.cb.open("");
    allowed.send(JSON.stringify({ type: "auth", token: "BROWSER" }));
    assert.deepEqual(browserWire.sent, [JSON.stringify({ type: "auth", token: "BROWSER" })]);
  } finally { await f.close(); }
});

for (const refused of ["unapproved", "wrong-computer", "guest-grant", "different-scopes"]) test(`working browser path is retained when preferred native identity is ${refused}`, async () => {
  const f = await fixture();
  try {
    if (refused === "unapproved") f.saved.native[0].token = "not-approved";
    if (refused === "wrong-computer") f.network.candidate.computerId = "another-computer";
    if (refused === "guest-grant") f.network.candidate.access.kind = "guest";
    if (refused === "different-scopes") f.network.candidate.access.scopes = ["admin", "files", "exec"];
    await f.recovery.check();
    assert.equal(f.changes.length, 0);
    assert.equal(f.transport.privateWay(), "browser");
    assert.equal(f.current().peer.token, "BROWSER");
  } finally { await f.close(); }
});

test("node-bound guest and agent grants never select the owner's saved native credential", async () => {
  for (const kind of ["guest", "agent"]) {
    const f = await fixture();
    try {
      f.setCurrent({ peer: peer("INVITED"), device: { ...device, access: { ...device.access, kind } } });
      await f.recovery.check();
      assert.deepEqual(f.traffic, []);
      assert.equal(f.changes.length, 0);
      assert.equal(f.transport.privateWay(), "browser");
    } finally { await f.close(); }
  }
});

test("no approved alternate means no browser startup or new authorization", async () => {
  const f = await fixture("native");
  try {
    f.saved.browser.length = 0;
    f.network.native = false;
    await f.recovery.check();
    assert.equal(f.changes.length, 0);
    assert.equal(f.traffic.filter(call => call.route === "browser").length, 0);
    assert.equal(f.transport.privateWay(), "native");
  } finally { await f.close(); }
});

test("slow standby retries share one wake per generation and concurrent checks retain one probe", async () => {
  const f = await fixture("native");
  let available = false, wakes = 0, recovery;
  try {
    f.network.native = false;
    const { createPrivateRecovery } = await f.dom.load("/src/app-watch.ts");
    recovery = createPrivateRecovery(config, { ...f.options, browser: async wake => {
      if (wake) wakes++;
      return available ? f.options.browser() : null;
    } });
    const first = recovery.check();
    assert.equal(recovery.check(), first, "concurrent callers share the same check");
    await first;
    await recovery.check(); await recovery.check();
    assert.equal(wakes, 1, "failed or slow startup is not reset by polling");
    await recovery.resume();
    assert.equal(wakes, 2, "a real resume permits one new network repair");
    available = true;
    await recovery.check();
    assert.deepEqual(f.changes.map(change => change.mode), ["browser"]);
    assert.equal(wakes, 2, "a late ready node is reused without another reset");
    assert.ok(f.traffic.filter(call => call.token).every(call => call.token === `Bearer ${call.route === "browser" ? "BROWSER" : "APP"}`));
  } finally { recovery?.stop(); await f.close(); }
});

test("confirmed native return permits one repair on the next loss without waiting for a healthy poll", async () => {
  const f = await fixture("native");
  let wakes = 0, recovery;
  try {
    const { createPrivateRecovery } = await f.dom.load("/src/app-watch.ts");
    recovery = createPrivateRecovery(config, { ...f.options, browser: async wake => {
      if (wake) wakes++;
      return f.options.browser();
    } });
    f.network.native = false; f.network.browser = false;
    await recovery.check();
    assert.equal(wakes, 1);
    f.network.browser = true;
    await recovery.check();
    f.network.native = true;
    await recovery.check();
    assert.deepEqual(f.changes.map(change => change.mode), ["browser", "native"]);
    f.network.native = false; f.network.browser = false;
    await recovery.check(); await recovery.check();
    assert.equal(wakes, 2, "each confirmed native return opens one later repair generation");
  } finally { recovery?.stop(); await f.close(); }
});

test("resume events deduplicate one background transition and stop removes their listeners", async () => {
  const f = await fixture("native");
  let hidden = false, wakes = 0, stop;
  Object.defineProperty(f.dom.document, "hidden", { configurable: true, get: () => hidden });
  try {
    f.network.native = false;
    const { watchForApp } = await f.dom.load("/src/app-watch.ts");
    stop = watchForApp(config, 5, { ...f.options, browser: async wake => { if (wake) wakes++; return null; } });
    await f.dom.waitFor(() => wakes === 1);
    await f.dom.waitFor(() => f.traffic.length >= 4);
    assert.equal(wakes, 1);
    hidden = true;
    f.dom.document.dispatchEvent(new f.dom.window.Event("visibilitychange"));
    f.dom.window.dispatchEvent(new f.dom.window.Event("pagehide"));
    hidden = false;
    f.dom.document.dispatchEvent(new f.dom.window.Event("visibilitychange"));
    f.dom.window.dispatchEvent(new f.dom.window.Event("pageshow"));
    f.dom.window.dispatchEvent(new f.dom.window.Event("focus"));
    await f.dom.waitFor(() => wakes === 2);
    assert.equal(wakes, 2, "visible/pageshow/focus share the same background generation");
    f.dom.window.dispatchEvent(new f.dom.window.Event("online"));
    await f.dom.waitFor(() => wakes === 3);
    stop();
    f.dom.window.dispatchEvent(new f.dom.window.Event("online"));
    f.dom.window.dispatchEvent(new f.dom.window.Event("pageshow"));
    assert.equal(wakes, 3, "a stopped watcher cannot wake a retained identity");
  } finally { stop?.(); await f.close(); }
});

test("stopping while a resumed node returns cannot dispatch a late probe or hand off", async () => {
  const f = await fixture("native");
  let release, entered = false, recovery;
  const delayed = new Promise(resolve => { release = resolve; });
  try {
    f.network.native = false;
    const { createPrivateRecovery } = await f.dom.load("/src/app-watch.ts");
    recovery = createPrivateRecovery(config, { ...f.options, browser: async () => { entered = true; return delayed; } });
    const checking = recovery.resume();
    await f.dom.waitFor(() => entered);
    recovery.stop();
    release(await f.options.browser());
    await checking;
    assert.deepEqual(f.changes, []);
    assert.equal(f.traffic.some(call => call.route === "browser"), false);
  } finally { release(null); recovery?.stop(); await f.close(); }
});

test("a late failed browser probe cannot wake another selected or restricted workspace", async () => {
  for (const changed of ["selection", "selected-peer", "identity", "computer", "guest", "scope", "approval"]) {
    const f = await fixture("native");
    let wakes = 0, recovery;
    try {
      f.network.native = false;
      const { createPrivateRecovery } = await f.dom.load("/src/app-watch.ts");
      recovery = createPrivateRecovery(config, { ...f.options, browser: async wake => {
        if (wake) wakes++;
        return { node: f.node, fetch: async () => {
          if (changed === "selection") f.setCurrent({ peer: peer("OTHER"), device });
          if (changed === "selected-peer") f.setSelected(peer("OTHER"));
          if (changed === "identity") f.setCurrent({ peer: peer("APP"), device: { ...device, id: "other-device" } });
          if (changed === "computer") f.setCurrent({ peer: peer("APP"), device: { ...device, computerId: "other-computer" } });
          if (changed === "guest") f.setCurrent({ peer: peer("APP"), device: { ...device, access: { ...device.access, kind: "guest" } } });
          if (changed === "scope") f.setCurrent({ peer: peer("APP"), device: { ...device, access: { ...device.access, scopes: ["admin"] } } });
          if (changed === "approval") f.saved.browser.length = 0;
          throw TypeError("held old probe failed");
        } };
      } });
      await recovery.check();
      assert.equal(wakes, 0, changed);
      assert.deepEqual(f.changes, []);
    } finally { recovery?.stop(); await f.close(); }
  }
});

test("fresh restoration cannot repair after its saved approval or selected workspace changes", async () => {
  for (const changed of ["selection", "approval", "mounted"]) {
    const f = await fixture("native");
    let wakes = 0, recovery;
    try {
      f.network.native = false; f.setCurrent(null);
      const { createPrivateRecovery } = await f.dom.load("/src/app-watch.ts");
      recovery = createPrivateRecovery(config, { ...f.options, browser: async wake => {
        if (wake) wakes++;
        return { node: f.node, fetch: async () => {
          if (changed === "selection") f.setSelected(peer("OTHER"));
          if (changed === "approval") f.saved.browser.length = 0;
          if (changed === "mounted") f.setCurrent({ peer: peer("APP"), device });
          throw TypeError("held fresh probe failed");
        } };
      } });
      await recovery.check();
      assert.equal(wakes, 0, changed);
      assert.deepEqual(f.changes, []);
    } finally { recovery?.stop(); await f.close(); }
  }
});

test("a delayed preferred-route probe cannot switch a stopped or newly restricted workspace", async () => {
  for (const change of ["stop", "guest", "scope-change"]) {
    const f = await fixture();
    let release;
    f.network.pendingDevice = new Promise(resolve => { release = resolve; });
    try {
      const checking = f.recovery.check();
      await f.dom.waitFor(() => f.traffic.length);
      if (change === "stop") f.recovery.stop();
      else f.setCurrent({ ...f.current(), device: { ...device, access: { ...device.access, ...(change === "guest" ? { kind: "guest" } : { scopes: ["admin"] }) } } });
      release();
      await checking;
      assert.equal(f.changes.length, 0, change);
      assert.equal(f.transport.privateWay(), "browser");
    } finally { release(); await f.close(); }
  }
});

test("standby startup restores only a saved browser profile and never asks it to log in", async () => {
  const dom = await startDom({ url: origin });
  const originalInstantiate = WebAssembly.instantiateStreaming;
  const registrations = [], scripts = [];
  try {
    const { existingBrowserNode } = await dom.load("/src/browser-node.ts");
    const readyConfig = { ...config, tailnet: { wasm: "client.wasm", exec: "exec.js" } };
    assert.equal(await existingBrowserNode(readyConfig), null);
    assert.deepEqual(registrations, [], "no saved identity means no registration/login");
    saveBrowserState(savedState());
    const append = dom.document.head.append.bind(dom.document.head);
    dom.document.head.append = (...nodes) => {
      append(...nodes);
      for (const script of nodes) if (script.tagName === "SCRIPT") { scripts.push(script.src); queueMicrotask(() => script.onload()); }
    };
    globalThis.Go = class { importObject = {}; run() { return new Promise(() => {}); } };
    WebAssembly.instantiateStreaming = async response => { assert.equal((await response).status, 200); return { instance: {} }; };
    let state = "NoState", starts = 0;
    const node = {
      start(cb) { starts++; state = "NeedsLogin"; cb.state(state); cb.authURL("https://login.tailscale.com/unused"); state = "Running"; cb.state(state); },
      status() { return { self: { state } }; },
      login() { assert.fail("recovery must not log in"); },
    };
    globalThis.reachTailnet = configuration => { registrations.push(configuration); return node; };
    assert.equal(await existingBrowserNode(readyConfig), null, "NeedsLogin keeps the active route unchanged");
    assert.equal(await existingBrowserNode(readyConfig), node, "late Running reuses the same node");
    assert.equal(registrations.length, 1);
    assert.equal(starts, 1);
    assert.equal(registrations[0].authKey, undefined);
    assert.equal(registrations[0].stateStorage.getState("_current-profile"), hex("profile-fixture"));
    assert.deepEqual(scripts, [origin + "/tailnet/exec.js"], "ordinary same-origin script loading, no blob/eval");
    assert.equal(dom.document.body.textContent, "", "no sign-in or invitation UI opened");
    state = "NeedsLogin";
    assert.equal(await existingBrowserNode(readyConfig), null, "an existing node that later loses authorization is unavailable");
    state = "Running";
    assert.equal(await existingBrowserNode(readyConfig), node);
    assert.equal(starts, 1);
  } finally {
    WebAssembly.instantiateStreaming = originalInstantiate;
    delete globalThis.Go;
    delete globalThis.reachTailnet;
    await dom.close();
  }
});

test("standby startup timeout retains the same node and can observe late recovery without re-enrollment", async t => {
  const dom = await startDom({ url: origin });
  const originalInstantiate = WebAssembly.instantiateStreaming;
  let state = "Starting", starts = 0, registrations = 0, wakes = 0, report, started;
  const starting = new Promise(resolve => { started = resolve; });
  const node = { status: () => ({ self: { state } }), start(cb) { starts++; report = cb; started(); },
    wake() { wakes++; state = "Running"; report.state(state); }, login() { assert.fail("no recovery login"); } };
  try {
    saveBrowserState(savedState());
    const { existingBrowserNode, browserRecoveryStatus } = await dom.load("/src/browser-node.ts");
    const { privateWay } = await dom.load("/src/tailnet-transport.ts");
    const append = dom.document.head.append.bind(dom.document.head);
    dom.document.head.append = (...nodes) => {
      append(...nodes);
      for (const script of nodes) if (script.tagName === "SCRIPT") queueMicrotask(() => script.onload());
    };
    globalThis.Go = class { importObject = {}; run() { return new Promise(() => {}); } };
    globalThis.reachTailnet = () => { registrations++; return node; };
    WebAssembly.instantiateStreaming = async () => ({ instance: {} });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const configWithClient = { ...config, tailnet: { wasm: "client.wasm", exec: "exec.js" } };
    const restoring = existingBrowserNode(configWithClient);
    await starting;
    t.mock.timers.tick(8000);
    assert.equal(await restoring, null);
    assert.equal(await existingBrowserNode(configWithClient), null);
    assert.deepEqual(browserRecoveryStatus(), { phase: "unavailable", retained: true, nodeState: "Starting" });
    assert.equal(privateWay(), "native");
    state = "NeedsLogin";
    report.state(state);
    assert.equal(await existingBrowserNode(configWithClient), null);
    state = "Starting";
    assert.equal(await existingBrowserNode(configWithClient, { wake: true }), node, "a retained node can be woken before it reports Running");
    assert.equal(wakes, 1);
    state = "Running";
    report.state(state);
    assert.equal(await existingBrowserNode(configWithClient), node);
    assert.equal(starts, 1);
    assert.equal(registrations, 1);
    assert.deepEqual(browserRecoveryStatus(), { phase: "running", retained: true, nodeState: "Running" });
    state = "PRIVATE-node-state-profile-key";
    assert.deepEqual(browserRecoveryStatus(), { phase: "running", retained: true, nodeState: "Unknown" });
    assert.equal(JSON.stringify(browserRecoveryStatus()).includes("PRIVATE"), false);
  } finally {
    t.mock.timers.reset();
    WebAssembly.instantiateStreaming = originalInstantiate;
    delete globalThis.Go;
    delete globalThis.reachTailnet;
    await dom.close();
  }
});

test("incomplete/corrupt persisted browser state cannot construct a new Tailscale identity", async () => {
  const dom = await startDom({ url: origin });
  const originalInstantiate = WebAssembly.instantiateStreaming;
  const registrations = [];
  try {
    const append = dom.document.head.append.bind(dom.document.head);
    dom.document.head.append = (...nodes) => {
      append(...nodes);
      for (const script of nodes) if (script.tagName === "SCRIPT") queueMicrotask(() => script.onload());
    };
    globalThis.Go = class { importObject = {}; run() { return new Promise(() => {}); } };
    WebAssembly.instantiateStreaming = async () => ({ instance: {} });
    globalThis.reachTailnet = configuration => {
      registrations.push(configuration);
      return { start(cb) { cb.state("Running"); }, status() { return { self: { state: "Running" } }; } };
    };
    const { existingBrowserNode } = await dom.load("/src/browser-node.ts");
    const variants = {
      "profile pointer alone": { "_current-profile": hex("profile-fixture") },
      "machine key alone": { _machinekey: hex(`privkey:${"1".repeat(64)}`) },
      "missing machine key": { ...savedState(), _machinekey: "" },
      "zero machine key": { ...savedState(), _machinekey: hex(`privkey:${"0".repeat(64)}`) },
      "corrupt hex": { ...savedState(), _profiles: "not-hex" },
      "corrupt JSON": { ...savedState(), _profiles: hex("not JSON") },
      "missing profile preferences": { ...savedState(), "profile-fixture": "" },
      "unrelated node": { ...savedState(), "profile-fixture": hex({ Config: { PrivateNodeKey: `privkey:${"2".repeat(64)}`, NodeID: "another-node" } }) },
      "zero node key": { ...savedState(), "profile-fixture": hex({ Config: { PrivateNodeKey: `privkey:${"0".repeat(64)}`, NodeID: "n-fixture" } }) },
    };
    for (const [reason, state] of Object.entries(variants)) {
      saveBrowserState(state);
      assert.equal(await existingBrowserNode({ ...config, tailnet: { wasm: "client.wasm", exec: "exec.js" } }), null, reason);
    }
    assert.deepEqual(registrations, []);
    assert.equal(dom.document.querySelectorAll("script").length, 0, "refuse before loading or constructing a runtime");
  } finally {
    WebAssembly.instantiateStreaming = originalInstantiate;
    delete globalThis.Go;
    delete globalThis.reachTailnet;
    await dom.close();
  }
});

for (const [mobile, userAgent] of mobiles) test(`${mobile} mocked handoff: app loss uses the public link with the app's own approval and automatically returns`, async () => {
  const f = await fixture("native");
  f.saved.browser = [];
  Object.defineProperty(f.dom.window.navigator, "userAgent", { configurable: true, value: userAgent });
  if (mobile.startsWith("iPad")) {
    Object.defineProperty(f.dom.window.navigator, "platform", { configurable: true, value: "MacIntel" });
    Object.defineProperty(f.dom.window.navigator, "maxTouchPoints", { configurable: true, value: 5 });
  }
  try {
    await f.recovery.check();
    assert.equal(f.changes.length, 0, "healthy native route remains preferred");
    f.network.native = false; f.network.public = true;
    await f.recovery.check();
    assert.equal(f.current().peer.token, "APP");
    assert.equal(f.transport.funnelBrowser(), true);
    assert.equal(f.transport.tailnetBrowser(), false);
    f.network.native = true;
    await f.recovery.check();
    assert.equal(f.current().peer.token, "APP");
    assert.equal(f.transport.funnelBrowser(), false);
    assert.deepEqual(f.changes.map(change => change.mode), ["funnel", "native"]);
    assert.equal(f.traffic.filter(call => call.route === "browser").length, 0, "the in-page node is never used beside the app");
    assert.ok(f.traffic.filter(call => call.token).every(call => call.token === "Bearer APP"), "only the app's own approval is used");
  } finally { await f.close(); }
});

for (const fallback of ["browser", "funnel"]) for (const path of ["/", "/files/smoke-deep-link"]) test(`mounted phone composer, acknowledged outbox and unknown in-flight send survive both handoffs (app → ${fallback} → app) at ${path}`, async () => {
  const chatId = "0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee";
  const chat = { agent: "codex", id: chatId, title: "Keep this draft", cwd: "/work", origin: "app", inApp: true, status: "idle", archived: false, updatedAt: Date.now(), createdAt: Date.now(), held: null };
  const dom = await startDom({ url: origin + path, fakes: { "src/browser-node.ts": "test/dom/fakes/private-recovery-node.mjs" } });
  const oldFetch = globalThis.fetch, oldSocket = globalThis.WebSocket;
  const traffic = [];
  let nativeOn = true, releaseSend, wakes = 0, prematureChecks = 0;
  const partialLoss = fallback === "browser" && path !== "/";
  const sendResult = new Promise(resolve => { releaseSend = resolve; });
  const queued = [{ id: "acknowledged-before-recovery", text: "Queued before recovery", images: 0, at: Date.now() }];
  const currentDevice = { ...device, capabilities: { files: true, terminal: true, apps: true, screen: true } };
  const serve = async (route, input, init = {}) => {
    const path = new URL(String(input), origin).pathname;
    const token = new Headers(init.headers).get("Authorization");
    traffic.push({ route, path, token, method: init.method || "GET" });
    // On the deep link the device endpoint still answers. The app recreates the watcher on
    // handoff, so a device-only check could immediately undo the fallback.
    if (route === "native" && !nativeOn) {
      if (!partialLoss || path !== "/api/device") throw TypeError("OS private route unavailable");
      // The original route can still refresh its device on wake. Permit
      // only one premature return so a regression cannot loop indefinitely.
      if (dom.document.documentElement.dataset.connection === "browser" && ++prematureChecks > 1)
        throw TypeError("Native route still unavailable");
    }
    if (route === "public" && nativeOn) throw TypeError("public link not used while the app works");
    if (path === "/reach-start.json") return Response.json({ ...config, tailnet: { wasm: "fixture.wasm", exec: "fixture.js" } });
    if (path === "/api/health") return Response.json({ product: "Reach", instance: "i1" });
    if (token && token !== `Bearer ${route === "browser" ? "BROWSER" : "APP"}`) return Response.json({}, { status: 401 });
    if (path === "/api/device") return Response.json(currentDevice);
    if (path.endsWith("/messages") && init.method === "POST") return Response.json(await sendResult);
    if (path === "/api/sessions") return Response.json({ sessions: [chat], errors: {} });
    if (path === "/api/sessions/health") return Response.json({ agents: [{ agent: "codex", name: "Codex", installed: true, signedIn: true, usable: true, supported: true }] });
    if (path === "/api/sessions/logos") return Response.json({ version: "1", logos: {} });
    if (path === "/api/sessions/models") return Response.json({ models: [], modes: [], mode: null });
    if (path.endsWith("/live")) {
      await new Promise(resolve => setTimeout(resolve, 30));
      return Response.json({ version: 1, status: "idle", error: null, prompts: [], streaming: "", activity: null, items: 0, outbox: queued });
    }
    if (path === `/api/sessions/codex/${chatId}`) return Response.json({ session: chat, items: [] });
    if (["/api/terminals", "/api/chats", "/api/handoffs"].includes(path)) return Response.json([]);
    return Response.json({ sessions: [], agents: [], activities: [], shortcuts: [], access: [], models: [], modes: [], commands: [] });
  };
  // Signed public-link requests carry this phone's device key.
  dom.window.fetch = (input, init) => serve(new Headers(init?.headers).has("Reach-Device-Key") ? "public" : "native", input, init);
  globalThis.fetch = (input, init) => dom.window.fetch(input, init);
  class Socket {
    static OPEN = 1; static CLOSED = 3;
    readyState = 1;
    constructor(url) { this.url = String(url); }
    send() {}
    close() { this.readyState = 3; }
  }
  dom.window.WebSocket = globalThis.WebSocket = Socket;
  const node = {
    wake() { wakes++; },
    fetch(request) {
      let done = false;
      return { abort() {}, response: serve("browser", request.url, { ...request, headers: Array.from({ length: request.headers.length / 2 }, (_, i) => request.headers.slice(i * 2, i * 2 + 2)) }).then(async response => {
        const bytes = new Uint8Array(await response.arrayBuffer());
        return { status: response.status, statusText: "OK", headers: [], read: async () => done ? null : (done = true, bytes), cancel() {} };
      }) };
    },
    websocket() { return { send() {}, close() {}, buffered: () => 0 }; },
  };
  globalThis.__reachPrivateRecoveryNode = node;
  for (const [key, value] of Object.entries({
    "reach.ways": "1", "reach.devices": JSON.stringify([peer("APP")]), "reach.active": "mac",
    "reach.browser.devices": JSON.stringify(fallback === "browser" ? [peer("BROWSER")] : []), "reach.browser.active": "mac",
    "reach.chatAgent": "codex", "reach.tailnet:_current-profile": "existing-approved-browser",
  })) localStorage.setItem(key, value);
  saveBrowserState(savedState());
  let view;
  try {
    const { default: App } = await dom.load("/src/App.tsx");
    view = await dom.render(dom.React.createElement(App));
    (await dom.waitFor(() => dom.document.querySelector('.mobile-nav [aria-label="Chat"]'))).click();
    (await dom.waitFor(() => [...dom.document.querySelectorAll(".chat-card")].find(card => /Keep this draft/.test(card.textContent)))).click();
    const input = await dom.waitFor(() => dom.document.querySelector('textarea[aria-label="Message"]'));
    await typeInto(input, "Send once even if its answer is late");
    const send = await dom.waitFor(() => dom.document.querySelector('[aria-label="Send"]:not(:disabled)'));
    send.click();
    await dom.waitFor(() => traffic.some(call => call.path.endsWith("/messages")));
    assert.equal(dom.window.location.pathname, path, "mounted navigation keeps the original SPA delivery path");
    const pending = await dom.waitFor(() => dom.document.querySelector(".as-user.pending"));
    await typeInto(input, "Keep this newer unsent draft");
    await dom.waitFor(() => /Queued before recovery/.test(dom.document.body.textContent));
    const before = structuredClone(dom.window.history.state);
    nativeOn = false;
    dom.window.dispatchEvent(new dom.window.Event("online"));
    await dom.waitFor(() => dom.document.documentElement.dataset.connection === fallback);
    await dom.waitFor(() => dom.document.querySelector('textarea[aria-label="Message"]') === input && input.value === "Keep this newer unsent draft");
    assert.equal(dom.document.querySelector(".as-user.pending"), pending, "unknown in-flight send stays mounted");
    await dom.waitFor(() => /Queued before recovery/.test(dom.document.body.textContent));
    if (partialLoss) {
      const offset = traffic.length;
      dom.window.dispatchEvent(new dom.window.Event("online"));
      const next = await dom.waitFor(() => traffic.slice(offset).find(c =>
        c.route === "native" && ["/api/health", "/api/device"].includes(c.path)));
      assert.equal(prematureChecks, 0, "a remounted watcher must wait for native health");
      assert.equal(next.path, "/api/health");
      assert.equal(dom.document.documentElement.dataset.connection, "browser");
    }
    nativeOn = true;
    dom.window.dispatchEvent(new dom.window.Event("online"));
    await dom.waitFor(() => !dom.document.documentElement.dataset.connection);
    let returned;
    try { returned = await dom.waitFor(() => dom.document.querySelector('textarea[aria-label="Message"]')); }
    catch (error) {
      error.message += `\nUI: ${dom.document.body.textContent.slice(-1800)}\nErrors: ${JSON.stringify(dom.errors)}\nRecent requests: ${JSON.stringify(traffic.slice(-18))}`;
      throw error;
    }
    assert.equal(returned, input, "the composer stays mounted through the return to native");
    assert.equal(input.value, "Keep this newer unsent draft");
    assert.deepEqual(dom.window.history.state, before, "navigation stays in the same document");
    queued.push({ id: "original-send-ack", text: "Send once even if its answer is late", images: 0, at: Date.now() });
    releaseSend({ messageId: "original-send-ack", queued: true });
    await dom.waitFor(() => !dom.document.querySelector('[aria-label="Send"]').disabled);
    assert.equal(input.value, "Keep this newer unsent draft", "late acknowledgement cannot replace the new draft");
    assert.equal(traffic.filter(call => call.path.endsWith("/messages")).length, 1, "one write across both recoveries");
    if (fallback === "browser") {
      assert.ok(wakes > 0, "the existing standby node wakes on recovery");
      assert.equal(traffic.some(call => call.route === "public"), false);
    } else {
      assert.equal(wakes, 0);
      assert.equal(traffic.filter(call => call.route === "browser").length, 0);
      assert.ok(traffic.some(call => call.route === "public"));
    }
    assert.ok(traffic.filter(call => call.token).every(call => call.token === `Bearer ${call.route === "browser" ? "BROWSER" : "APP"}`));
    assert.deepEqual(dom.errors, []);
  } finally {
    releaseSend({ queued: true });
    await view?.unmount();
    globalThis.fetch = oldFetch;
    globalThis.WebSocket = oldSocket;
    delete globalThis.__reachPrivateRecoveryNode;
    await dom.close();
  }
});

test("an owner prefers either private route over a working gateway across repeated outages", async () => {
  const f = await fixture("native");
  try {
    f.network.public = true;
    f.network.native = false;
    await f.recovery.check();
    assert.equal(f.transport.privateWay(), "browser");
    assert.equal(f.traffic.some(call => call.route === "public"), false);
    f.network.browser = false;
    await f.recovery.resume();
    assert.equal(f.transport.privateWay(), "funnel");
    f.network.browser = true;
    await Promise.all([f.recovery.check(), f.recovery.check()]);
    assert.equal(f.transport.privateWay(), "browser");
    f.network.native = true;
    await f.recovery.resume();
    assert.deepEqual(f.changes.map(c => c.mode), ["browser", "funnel", "browser", "native"]);
    assert.equal(new Set(f.changes.map(c => c.peer.workspaceKey)).size, 1);
    assert.ok(f.traffic.every(call => call.method === "GET"));
    assert.ok(f.traffic.filter(call => call.token).every(call => call.token ===
      (call.route === "browser" ? "Bearer BROWSER" : "Bearer APP")));
  } finally { await f.close(); }
});

test("matching computer and scopes cannot substitute a different owner grant", async () => {
  const f = await fixture("native");
  try {
    f.current().device.ownerGrant = "original";
    f.network.candidate.ownerGrant = "unrelated";
    f.network.native = false;
    f.network.public = true;
    await f.recovery.resume();
    assert.equal(f.changes.length, 0);
    f.network.candidate.ownerGrant = "original";
    await f.recovery.check();
    assert.equal(f.transport.privateWay(), "browser");
  } finally { await f.close(); }
});

for (const cold of [false, true]) test(`ambiguous approval is never probed across stores (cold=${cold})`, async () => {
  const f = await fixture("native");
  try {
    f.saved.browser[0].token = f.saved.native[0].token;
    f.network.native = false;
    f.network.public = true;
    if (cold) f.setCurrent(null);
    await f.recovery.check();
    assert.equal(f.traffic.some(call => call.route !== "native" && call.token), false);
    assert.deepEqual(f.changes, []);
  } finally { await f.close(); }
});

test("removing a saved native approval during a gateway upgrade cancels the late reply", async () => {
  const f = await fixture("native");
  const pending = Promise.withResolvers();
  try {
    f.network.native = false;
    f.network.public = true;
    f.network.browser = false;
    await f.recovery.check();
    assert.equal(f.transport.privateWay(), "funnel");
    f.traffic.length = 0;
    f.network.native = true;
    f.network.pendingDevice = pending.promise;
    const checking = f.recovery.check();
    await f.dom.waitFor(() => f.traffic.some(call => call.route === "native" && call.token === "Bearer APP"));
    f.saved.native.length = 0;
    pending.resolve();
    await checking;
    assert.deepEqual(f.changes.map(change => change.mode), ["funnel"]);
    assert.equal(f.transport.privateWay(), "funnel");
  } finally { pending.resolve(); await f.close(); }
});

for (const cold of [true, false]) test(`a changed selected grant cancels a held browser reply (cold=${cold})`, async () => {
  const f = await fixture("native");
  const pending = Promise.withResolvers();
  try {
    f.network.native = false;
    f.current().device.ownerGrant = f.network.candidate.ownerGrant = "first";
    const selection = { ...f.current().peer, ownerGrant: "first" };
    f.setSelected(selection);
    if (cold) f.setCurrent(null);
    f.network.pendingDevice = pending.promise;
    const checking = f.recovery.check();
    await f.dom.waitFor(() => f.traffic.some(call => call.route === "browser" && call.token === "Bearer BROWSER"));
    f.setSelected({ ...selection, ownerGrant: "second" });
    pending.resolve();
    await checking;
    assert.deepEqual(f.changes.map(change => change.mode), []);
    assert.equal(f.transport.privateWay(), "native");
  } finally { pending.resolve(); await f.close(); }
});

for (const path of ["native", "browser", "funnel", "none", "unrelated"]) test(`Home Screen browser session without a loaded device recovers via ${path}`, async () => {
  const f = await fixture("browser");
  try {
    const selected = Object.assign(f.saved.browser[0], { ownerGrant: "paired" });
    f.saved.native[0].ownerGrant = "paired";
    f.setSelected(selected);
    f.setCurrent(null);
    f.network.candidate.ownerGrant = path === "unrelated" ? "different" : "paired";
    f.network.native = path === "native" || path === "unrelated";
    f.network.browser = path === "browser";
    f.network.public = true;
    if (path === "none") f.network.publicStatus = 403;
    await Promise.all([f.recovery.resume(), f.recovery.check()]);
    const expected = ["none", "unrelated"].includes(path) ? [] : [path];
    assert.deepEqual(f.changes.map(change => change.mode), expected);
    assert.equal(f.traffic.filter(c => c.route === "native" && c.token).length, f.network.native ? 1 : 0);
    assert.ok(f.traffic.some(c => c.route === "native" && c.url.endsWith("/api/health") && !c.token));
    assert.ok(f.traffic.every(c => c.method === "GET" && (!c.token || c.token ===
      (c.route === "browser" ? "Bearer BROWSER" : "Bearer APP"))));
    if (path === "native" || path === "browser") assert.ok(!f.traffic.some(c => c.route === "public"));
    if (path === "funnel") {
      f.network.native = true;
      await f.recovery.resume();
      assert.deepEqual(f.changes.map(c => c.mode), ["funnel", "native"]);
    }
  } finally { await f.close(); }
});

test("a private-port Home Screen approval survives repeated signed gateway handoffs without rewriting storage", async () => {
  const f = await fixture("native");
  try {
    f.saved.browser.length = 0;
    f.network.public = true;
    f.network.candidate.ownerGrant = f.current().device.ownerGrant = "paired";
    Object.assign(f.saved.native[0], { url: config.origin, ownerGrant: "paired" });
    Object.assign(f.current().peer, f.saved.native[0]);
    const before = JSON.stringify(f.saved);
    for (let cycle = 0; cycle < 3; cycle++) {
      f.network.native = false;
      await Promise.all([f.recovery.resume(), f.recovery.check()]);
      assert.equal(f.transport.privateWay(), "funnel", "outage " + cycle);
      f.network.native = true;
      await f.recovery.resume();
      assert.equal(f.transport.privateWay(), "native");
      assert.equal(f.current().peer.url, config.home);
    }
    assert.deepEqual(f.changes.map(change => change.mode), ["funnel", "native", "funnel", "native", "funnel", "native"]);
    assert.equal(JSON.stringify(f.saved), before);
    assert.equal(new Set(f.changes.map(change => change.peer.workspaceKey)).size, 1);
    assert.ok(f.traffic.every(call => call.method === "GET" && (!call.token || call.token === "Bearer APP")));
  } finally { await f.close(); }
});

for (const cold of [true, false]) test(`browser startup exception still allows authenticated gateway recovery (cold=${cold})`, async () => {
  const f = await fixture("native");
  try {
    f.network.public = true;
    f.network.native = false;
    if (cold) f.setCurrent(null);
    f.options.browser = async () => { throw Error("standby unavailable"); };
    await Promise.all([f.recovery.check(), f.recovery.check()]);
    assert.deepEqual(f.changes.map(c => c.mode), ["funnel"]);
    assert.equal(f.traffic.filter(c => c.route === "public" && c.token === "Bearer APP").length, 1);
    f.network.native = true;
    await f.recovery.resume();
    assert.deepEqual(f.changes.map(c => c.mode), ["funnel", "native"]);
    assert.ok(f.traffic.every(call => call.method === "GET"));
  } finally { await f.close(); }
});

for (const status of [401, 403]) test(`wake with healthy network and native device ${status} recovers only the paired browser grant`, async () => {
  const f = await fixture("native");
  try {
    f.current().device.ownerGrant = "paired";
    f.saved.browser[0].ownerGrant = "paired";
    f.network.nativeStatus = status;
    f.network.candidate.ownerGrant = "unrelated";
    f.network.public = true;
    await f.recovery.resume();
    assert.equal(f.changes.length, 0);
    f.network.candidate.ownerGrant = "paired";
    await f.recovery.check();
    assert.deepEqual(f.changes.map(change => [change.mode, change.peer.token]), [["browser", "BROWSER"]]);
    assert.equal(f.traffic.some(call => call.route === "public"), false);
    delete f.network.nativeStatus;
    await f.recovery.check();
    assert.deepEqual(f.changes.map(change => change.mode), ["browser", "native"]);
  } finally { await f.close(); }
});

for (const wake of ["resume", "timer gap"]) test(`standalone ${wake} revalidates the device even without visibility events`, async t => {
  const f = await fixture("native");
  let stop, step = 0;
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + step);
  try {
    f.current().device.ownerGrant = f.saved.browser[0].ownerGrant = f.network.candidate.ownerGrant = "paired";
    const { watchForApp } = await f.dom.load("/src/app-watch.ts");
    stop = watchForApp(config, 20, f.options);
    await f.dom.waitFor(() => f.traffic.length >= 2);
    assert.equal(f.traffic.some(call => call.url.endsWith("/api/device")), false);
    f.network.nativeStatus = 403;
    if (wake === "resume") f.dom.document.dispatchEvent(new f.dom.window.Event("resume"));
    else step = 30000;
    await f.dom.waitFor(() => f.changes.length, 1500);
    assert.equal(f.changes[0].mode, "browser");
    assert.ok(f.traffic.every(call => call.method === "GET" && call.route !== "public"));
  } finally { stop?.(); await f.close(); }
});

test("a suspended health body that ignores abort cannot hold all later recovery", async () => {
  const f = await fixture("native");
  let release, recovery;
  try {
    const { createPrivateRecovery } = await f.dom.load("/src/app-watch.ts");
    recovery = createPrivateRecovery(config, { ...f.options, nativeFetch: async () => ({
      ok: true, json: () => new Promise(resolve => { release = resolve; }),
    }) });
    const held = recovery.check();
    await f.dom.waitFor(() => release);
    await f.dom.waitFor(() => f.changes.length, 2500);
    await held;
    release({ product: "Reach" });
    assert.deepEqual(f.changes.map(change => change.mode), ["browser"]);
    assert.ok(f.traffic.every(call => call.method === "GET"));
  } finally { recovery?.stop(); release?.({}); await f.close(); }
});
