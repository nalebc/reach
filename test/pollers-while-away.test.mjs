import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { startDom, settle } from "./dom/harness.mjs";

// A phone in a pocket kept asking the Mac who was waiting, every three
// seconds, and then showed what it had from before it was put down. These
// reads stop while the page is away and happen once the moment it is back
// (bug bash, Dec 6).
let dom, React, useAgentAdmissions;
const peer = { id: "mac", name: "My Mac", url: "https://mac.test", token: "owner", platform: "darwin" };
let calls = [];
let hidden = false;
before(async () => {
  dom = await startDom();
  React = dom.React;
  Object.defineProperty(dom.document, "hidden", { get: () => hidden, configurable: true });
  globalThis.fetch = dom.window.fetch = async (url) => {
    calls.push(new URL(url).pathname);
    return new Response(JSON.stringify([]), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  ({ useAgentAdmissions } = await dom.load("/src/agent-admissions.tsx"));
});
after(async () => dom?.close());
const away = async () => {
  hidden = true;
  dom.update(() => dom.document.dispatchEvent(new dom.window.Event("visibilitychange")));
  await settle();
};
const back = async () => {
  hidden = false;
  dom.update(() => dom.document.dispatchEvent(new dom.window.Event("visibilitychange")));
  await settle();
};

test("who is waiting is not asked while the phone is away, and is asked at once on return", async () => {
  calls = [];
  hidden = false;
  function Probe() {
    useAgentAdmissions(peer, true);
    return null;
  }
  const view = await dom.render(React.createElement(Probe));
  await settle();
  const first = calls.length;
  assert.ok(first >= 1, "asked once while in front");

  await away();
  const whenAway = calls.length;
  await settle(120);
  assert.equal(calls.length, whenAway, "nothing is asked while away");

  await back();
  assert.ok(calls.length > whenAway, "asked again the moment it is back");
  await view.unmount();
});
