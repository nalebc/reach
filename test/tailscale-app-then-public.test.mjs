import test from "node:test";
import assert from "node:assert/strict";
import { startDom, settle } from "./dom/harness.mjs";

// An app-only client has no browser grant. Recovery may restore a verified
// browser grant but must never manufacture one. The network is simulated.
const origin = "https://mac.t.ts.net";
const config = { product: "Reach", origin: origin + ":8443", home: origin, name: "Mac", instance: "i1", tailnet: { wasm: "client.wasm", exec: "exec.js" } };
const peer = token => ({ id: "mac", computerId: "computer-1", name: "Mac", url: origin, token, platform: "darwin" });
const device = { id: "mac", computerId: "computer-1", name: "Mac", platform: "darwin", access: { kind: "device", scopes: ["admin", "files"], expiresAt: Date.now() + 60000 } };

async function recovery({ current = true, native = ["APP"], browser = ["BROWSER"] } = {}) {
  const dom = await startDom({ url: origin });
  const net = { app: false, public: false };
  const booted = [], changes = [], publicCalls = [];
  const saved = { native: native.map(peer), browser: browser.map(peer) };
  const nativeFetch = async () => { if (!net.app) throw TypeError("The Tailscale app is off"); return Response.json(device); };
  dom.window.fetch = nativeFetch;
  const { createPrivateRecovery } = await dom.load("/src/app-watch.ts");
  const { activateFunnelTransport } = await dom.load("/src/device-transport.ts");
  let active = current ? { peer: peer("APP"), device } : null;
  const watcher = createPrivateRecovery(config, {
    mode: () => "native",
    current: () => active,
    peers: way => saved[way],
    nativeFetch,
    browser: async wake => { booted.push(wake); return null; },
    funnel: {
      fetch: async (url, init) => {
        publicCalls.push([String(url), new Headers(init?.headers).get("Authorization")]);
        if (!net.public) throw TypeError("Public link is slow");
        return Response.json(device);
      },
      activate: url => activateFunnelTransport(url, "funnel"),
    },
    handoff(change) { changes.push(change); active = { peer: change.peer, device: change.device }; },
  });
  return { dom, net, booted, changes, publicCalls, watcher, close: async () => { watcher.stop(); await dom.close(); } };
}

for (const running of [true, false]) test(`${running ? "a running" : "a freshly opened"} app owner never boots the in-page node when the app goes off; the public link takes over`, async () => {
  const f = await recovery({ current: running, browser: [] });
  try {
    await f.watcher.check();
    await f.watcher.resume();
    await f.watcher.check();
    assert.deepEqual(f.booted, [], "no browser grant means no in-page recovery");
    assert.equal(f.changes.length, 0);
    assert.ok(f.publicCalls.length >= 1, "the public link is tried while the app is off");
    f.net.public = true;
    await f.watcher.check();
    assert.equal(f.changes.at(-1)?.mode, "funnel");
    assert.equal(f.changes.at(-1)?.peer.token, "APP", "the app's own approval is reused on the public link");
    assert.deepEqual(f.booted, []);
  } finally { await f.close(); }
});

test("a browser-only owner (no Tailscale app approval) still restores its in-page node", async () => {
  const f = await recovery({ current: false, native: [] });
  try {
    await f.watcher.check();
    assert.equal(f.booted.length, 1, "owners who never had the app keep their browser connection");
  } finally { await f.close(); }
});

// The real start page (src/start.ts) with the app's approval saved.
async function startPage({ app = false, publicUp = false, saved = [peer("APP")] } = {}) {
  const net = { app, public: publicUp, wasm: 0, scripts: 0, instantiated: 0, publicProbes: 0 };
  const boots = [];
  const dom = await startDom({
    url: origin + "/",
    fakes: { "src/main.tsx": "test/dom/fakes/start-workspace.mjs", "src/passkeys.ts": "test/dom/fakes/start-passkeys.mjs" },
    routes: {
      "/reach-start.json": () => config,
      "/tailnet/client.wasm": () => { net.wasm++; return new Response("wasm"); },
      "/api/health": init => {
        // The signed public probe carries this phone's device key.
        if (new Headers(init?.headers).has("Reach-Device-Key")) {
          net.publicProbes++;
          if (!net.public) throw TypeError("Public link is slow");
          return Response.json({ product: "Reach", instance: "i1" });
        }
        if (!net.app) throw TypeError("The Tailscale app is off");
        return Response.json({ product: "Reach", instance: "i1" });
      },
      "/api/device": () => { if (!net.app) throw TypeError("The Tailscale app is off"); return device; },
    },
  });
  dom.document.body.innerHTML = '<main id="start"></main><div id="root"></div>';
  localStorage.setItem("reach.ways", "1");
  localStorage.setItem("reach.devices", JSON.stringify(saved));
  if (saved.length) {
    // An older in-page sign-in left its profile behind on this phone.
    for (const [key, value] of Object.entries({ "_current-profile": "70", _machinekey: "70" })) localStorage.setItem("reach.tailnet:" + key, value);
    localStorage.setItem("reach.tailnet.used", "1");
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, "__reachStartTest");
  globalThis.__reachStartTest = { boots, face: false, faceAnswer: new Promise(() => {}) };
  dom.window.fetch = globalThis.fetch;
  const append = dom.document.head.append.bind(dom.document.head);
  dom.document.head.append = (...nodes) => {
    append(...nodes);
    for (const node of nodes) if (node.tagName === "SCRIPT") { net.scripts++; queueMicrotask(() => node.onerror?.()); }
  };
  const instantiate = WebAssembly.instantiateStreaming;
  WebAssembly.instantiateStreaming = async () => { net.instantiated++; return { instance: {} }; };
  await dom.load("/src/start.ts");
  return { dom, net, boots,
    wake: () => dom.window.dispatchEvent(new dom.window.Event("online")),
    close: async () => {
      dom.window.dispatchEvent(new dom.window.Event("pagehide"));
      await settle();
      WebAssembly.instantiateStreaming = instantiate;
      if (previous) Object.defineProperty(globalThis, "__reachStartTest", previous); else delete globalThis.__reachStartTest;
      delete globalThis.__reachHomeOrigin;
      await dom.close();
    },
  };
}

test("opening Reach with the app off and a slow public link keeps trying app → public, never the in-page node", async () => {
  const f = await startPage();
  try {
    await f.dom.waitFor(() => f.net.publicProbes >= 1, 3000);
    await settle(400);
    assert.equal(f.boots.length, 0);
    assert.equal(f.net.wasm + f.net.instantiated + f.net.scripts, 0, "the in-page Tailscale node is never downloaded or started");
    assert.doesNotMatch(f.dom.document.body.textContent, /Sign in with Tailscale/);
    f.net.public = true;
    f.wake();
    await f.dom.waitFor(() => f.boots.length, 6000);
    assert.equal(f.boots[0].way, "funnel");
    assert.equal(f.net.wasm + f.net.instantiated + f.net.scripts, 0);
  } finally { await f.close(); }
});

for (const event of ["online", "visibilitychange", "timer"]) test(`opening Reach when the app comes back first goes private, not public (${event})`, async () => {
  const f = await startPage();
  try {
    await f.dom.waitFor(() => f.net.publicProbes >= 1, 3000);
    f.net.app = true;
    if (event === "online") f.wake();
    else if (event === "visibilitychange") f.dom.document.dispatchEvent(new f.dom.window.Event("visibilitychange"));
    await f.dom.waitFor(() => f.boots.length, 7000);
    assert.equal(f.boots[0].way, "native");
    assert.equal(f.net.wasm + f.net.instantiated + f.net.scripts, 0);
  } finally { await f.close(); }
});

test("when nothing answers, the start page says Reach isn't available instead of looking frozen, and still opens later", async () => {
  const f = await startPage();
  try {
    await f.dom.waitFor(() => /isn’t available right now/.test(f.dom.document.body.textContent), 20000);
    assert.ok([...f.dom.document.querySelectorAll("button")].some(button => button.textContent === "Try again"));
    assert.equal(f.net.wasm + f.net.instantiated + f.net.scripts, 0);
    f.net.public = true;
    [...f.dom.document.querySelectorAll("button")].find(button => button.textContent === "Try again").click();
    await f.dom.waitFor(() => f.boots.length, 3000);
    assert.equal(f.boots[0].way, "funnel");
  } finally { await f.close(); }
});

// First open: a brand-new phone (nothing saved), or one that only ever used
// the public link. A slow first public probe must not drop it into the
// in-page node: keep trying app → public.
for (const [name, saved] of [["a brand-new phone", []], ["a phone that only used the public link", [{ ...peer("APP"), transport: "funnel" }]]]) test(`first open on ${name}: a slow public link is retried, never the in-page node`, async () => {
  const f = await startPage({ saved });
  try {
    await f.dom.waitFor(() => f.net.publicProbes >= 1, 3000);
    await settle(400);
    assert.equal(f.boots.length, 0);
    assert.equal(f.net.wasm + f.net.instantiated + f.net.scripts, 0);
    f.net.public = true;
    f.wake();
    await f.dom.waitFor(() => f.boots.length, 6000);
    assert.equal(f.boots[0].way, "funnel");
    assert.equal(f.net.wasm + f.net.instantiated + f.net.scripts, 0);
  } finally { await f.close(); }
});

test("a brand-new phone with no public link at all gets the browser's own Tailscale sign-in only after Reach has kept trying for a while", async () => {
  const f = await startPage({ saved: [] });
  try {
    await f.dom.waitFor(() => f.net.publicProbes >= 1, 3000);
    await settle(3000);
    assert.equal(f.net.wasm + f.net.instantiated + f.net.scripts, 0, "not after one slow probe");
    await f.dom.waitFor(() => f.net.wasm + f.net.scripts > 0, 16000);
    assert.equal(f.boots.length, 0);
  } finally { await f.close(); }
});

test("only a confirmed matching device key marks the signed fallback ready", async () => {
  const dom = await startDom({ url: config.origin });
  const calls = [];
  let retries = 0;
  try {
    let key;
    dom.window.fetch = async (input, init) => {
      assert.equal(String(input), origin + "/api/device/funnel-key");
      calls.push(JSON.parse(init.body));
      if (calls.length === 1) return new Response("", { status: 404 });
      if (calls.length === 2) return Response.json({ ok: true, keyThumbprint: "different" });
      return Response.json({ ok: true, keyThumbprint: key.thumbprint });
    };
    const { ensureFunnelKeyBound, ensureDeviceKey } = await dom.load("/src/device-transport.ts");
    key = await ensureDeviceKey();
    const bind = () => ensureFunnelKeyBound(peer("APP"), undefined, () => retries++);
    assert.equal(await bind(), false);
    assert.equal(await bind(), false);
    assert.equal(await bind(), true);
    assert.equal(await bind(), true);
    assert.equal(retries, 1);
    assert.equal(calls.length, 3);
    assert.equal(new Set(calls.map(c => c.nonce)).size, 3);
  } finally { await dom.close(); }
});
