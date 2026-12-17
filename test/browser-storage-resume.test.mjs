import test from "node:test";
import assert from "node:assert/strict";
import { startDom, settle } from "./dom/harness.mjs";

async function fixture(t, options) {
  const dom = await startDom(options);
  const saved = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const opens = [];
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: {
    open(name) {
      const req = { name };
      opens.push(req);
      return req;
    },
  } });
  t.after(async () => {
    if (saved) Object.defineProperty(globalThis, "indexedDB", saved);
    else delete globalThis.indexedDB;
    await dom.close();
  });
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) =>
    real(fn, [1500, 3000, 5000].includes(ms) ? 10 : ms, ...args));
  return { dom, opens };
}

test("a frozen invite key store cannot stall access or write a key after timeout", async t => {
  const { dom, opens } = await fixture(t);
  const { browserFunnelKeys } = await dom.load("/src/funnel-agent.ts");
  const keys = browserFunnelKeys();
  const attempt = keys.write("test", {}, Date.now() + 60000).then(() => "saved", () => "failed");
  assert.equal(await Promise.race([attempt, settle(100).then(() => "stuck")]), "failed");
  let closed = 0;
  opens[0].result = { close() { closed++; }, transaction() { assert.fail("late write"); } };
  opens[0].onsuccess();
  assert.equal(closed, 1);
  const again = keys.read("test");
  assert.equal(opens.length, 2);
  opens[1].onblocked();
  await assert.rejects(again, /storage/);
});

test("an unresponsive icon database does not block the live app icon request", async t => {
  let reads = 0;
  const { dom, opens } = await fixture(t, { routes: { "/api/apps/icons": () => {
    reads++;
    return { icons: {} };
  } } });
  const { useAppIcon } = await dom.load("/src/app-icons.ts");
  function Logo() {
    useAppIcon({ id: "example", url: "https://reach.test", token: "test" }, "app", true);
    return null;
  }
  const view = await dom.render(dom.React.createElement(Logo));
  await settle(200);
  assert.equal(opens[0].name, "reach-app-icons");
  assert.equal(reads, 1);
  await view.unmount();
});

test("a lost service worker lookup cannot consume an old notification decision later", async t => {
  const { dom } = await fixture(t);
  const { takeNotificationIntent } = await dom.load("/src/notification-bridge.ts");
  const lookup = Promise.withResolvers();
  Object.defineProperty(dom.window.navigator, "serviceWorker", { configurable: true, value: { getRegistration: () => lookup.promise } });
  const action = takeNotificationIntent("a".repeat(36));
  const result = await Promise.race([action, settle(100).then(() => "stuck")]);
  let sent = 0;
  lookup.resolve({ active: { postMessage() { sent++; } } });
  await settle(40);
  assert.equal(result, null);
  assert.equal(sent, 0);
});
