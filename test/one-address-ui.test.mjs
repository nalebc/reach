import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { startDom } from "./dom/harness.mjs";

// One address, in the browser: signed in without the Tailscale app, the page's
// own tailnet node carries Reach's requests. Whether the app is on must still
// be asked over the phone's own connection.
let dom, watchForApp, installTailnet, api;
const native = [];
let appOn = false;
before(async () => {
  dom = await startDom({ mobile: true });
  // The browser's own fetch: the computer answers it only with the app on.
  dom.window.fetch = async (url, init) => {
    const authorization = new Headers(init?.headers).get("Authorization");
    native.push({ url: String(url), authorization });
    if (!appOn) return new Response("Not found.", { status: 404 });
    if (String(url) === config.home + "/api/health") return Response.json({ product: "Reach", instance: "i1" });
    if (String(url) !== config.home + "/api/device" || authorization !== "Bearer APP")
      return new Response("Forbidden", { status: 403 });
    return Response.json({ id: "mac", name: "Mac", platform: "darwin", access: { kind: "device", scopes: ["admin"] } });
  };
  ({ watchForApp } = await dom.load("/src/app-watch.ts"));
  ({ installTailnet } = await dom.load("/src/tailnet-transport.ts"));
  api = await dom.load("/src/api.ts");
});
after(async () => dom?.close());

const config = {
  product: "Reach",
  origin: "https://mac.t.ts.net:8443",
  home: "https://mac.t.ts.net",
  name: "Mac",
  instance: "i1",
  tailnet: null,
};

test("automatic private recovery checks the phone's own approved credential, never the page's node", async () => {
  // The page's node always reaches the computer.
  const throughNode = [];
  installTailnet(
    {
      fetch(request) {
        throughNode.push(request.url);
        return {
          response: Promise.resolve({
            status: 200,
            statusText: "OK",
            headers: ["content-type", "application/json"],
            read: (() => {
              let sent = false;
              return async () =>
                sent ? null : ((sent = true), new TextEncoder().encode('{"product":"Reach","instance":"i1"}'));
            })(),
            cancel() {},
          }),
          abort() {},
        };
      },
      websocket() {},
    },
    "t.ts.net",
  );
  // In a browser the global fetch is the window's: now the node's router.
  globalThis.fetch = dom.window.fetch;
  const changes = [];
  const peer = token => ({ id: "mac", name: "Mac", url: config.home, token, platform: "darwin" });
  const stop = watchForApp(config, 20, {
    current: () => ({ peer: peer("BROWSER"), device: { id: "mac", access: { kind: "device", scopes: ["admin"] } } }),
    peers: mode => [peer(mode === "native" ? "APP" : "BROWSER")],
    handoff: change => changes.push(change),
  });
  try {
    await dom.waitFor(() => native.length >= 2);
    assert.equal(changes.length, 0, "keep the browser while native is unavailable");
    // Assert outside fetch because the watcher catches failed probes.
    const health = { url: config.home + "/api/health", authorization: null };
    for (const request of native) assert.deepEqual(request, health, "no credential on an unavailable route");
    const before = native.length;
    appOn = true;
    await dom.waitFor(() => changes.length);
    assert.deepEqual(native.slice(before), [
      health,
      { url: config.home + "/api/device", authorization: "Bearer APP" },
    ], "verify health before presenting the native approval at the same address");
    assert.deepEqual(throughNode, [], "never through the page's node");
    assert.equal(changes[0].peer.token, "APP", "automatic switch uses native's own approval");
    assert.equal(dom.document.querySelector(".start-switch"), null, "no switch button needed");
  } finally {
    stop();
  }
});

// With the app on and signed in from the browser are two Tailscale devices,
// each approved on its own: each way keeps its own saved computers.
test("each way in keeps its own approval: turning the app off and on never asks again", () => {
  const ls = dom.window.localStorage;
  const html = dom.document.documentElement;
  ls.clear();
  const mac = (token) => ({ id: "mac", name: "Mac", url: "https://mac.t.ts.net", token, platform: "darwin" });
  try {
    delete html.dataset.connection; // the Tailscale app
    api.savePeers([mac("APP")]);
    ls.setItem(api.activeKey(), "mac");
    html.dataset.connection = "browser"; // app off: signed in from the browser
    assert.deepEqual(api.readPeers(), [], "the app's approval isn't this browser device's");
    api.savePeers([mac("BROWSER")]);
    ls.setItem(api.activeKey(), "mac");
    delete html.dataset.connection; // app back on
    assert.equal(api.readPeers()[0].token, "APP", "still approved");
    html.dataset.connection = "browser";
    assert.equal(api.readPeers()[0].token, "BROWSER", "and so is the browser way");
    assert.deepEqual(
      Object.keys({ ...ls }).sort(),
      ["reach.active", "reach.browser.active", "reach.browser.devices", "reach.devices"],
    );
  } finally {
    delete html.dataset.connection;
    ls.clear();
  }
});

test("what this address saved before (only ever the browser way) moves to it, once", () => {
  const fake = (entries) => {
    const store = new Map(entries);
    return {
      store,
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };
  };
  const s = fake([["reach.devices", "[browser]"], ["reach.active", "mac"]]);
  // The private address (its port) was always the app way; development too.
  api.separateWays(s, { port: "8443", hostname: "mac.t.ts.net" });
  api.separateWays(s, { port: "", hostname: "localhost" });
  assert.equal(s.store.get("reach.devices"), "[browser]", "left alone");
  api.separateWays(s, { port: "", hostname: "mac.t.ts.net" });
  assert.deepEqual(Object.fromEntries(s.store), {
    "reach.browser.devices": "[browser]",
    "reach.browser.active": "mac",
    "reach.ways": "1",
  });
  // Once only: what the app way saves from now on stays its own.
  s.store.set("reach.devices", "[app]");
  api.separateWays(s, { port: "", hostname: "mac.t.ts.net" });
  assert.equal(s.store.get("reach.devices"), "[app]");
  // Never over something the browser way saved already.
  const t = fake([["reach.devices", "[old]"], ["reach.browser.devices", "[kept]"]]);
  api.separateWays(t, { port: "", hostname: "mac.t.ts.net" });
  assert.equal(t.store.get("reach.browser.devices"), "[kept]");
  assert.equal(t.store.has("reach.devices"), false, "the app way starts at Connect");
});

test("clean", () => assert.deepEqual(dom.errors, []));
