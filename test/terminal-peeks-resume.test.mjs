import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { startDom, settle } from "./dom/harness.mjs";

// Home's terminal previews back off up to 30 s after a dropped connection.
// A phone that was away for a while came back to previews that stayed frozen
// for the rest of that wait (bug bash, Dec 6): a return starts them again now.
let dom, React, useTerminalPeeks, made;
class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  constructor(url) {
    this.url = String(url);
    this.readyState = 1;
    this.sent = [];
    made.push(this);
    queueMicrotask(() => this.onopen?.({}));
  }
  send(value) {
    this.sent.push(value);
  }
  close() {
    this.drop(1000);
  }
  // The connection goes away without this page asking.
  drop(code = 1006) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code });
  }
}
before(async () => {
  dom = await startDom();
  React = dom.React;
  made = [];
  dom.window.WebSocket = FakeSocket;
  globalThis.WebSocket = FakeSocket;
  ({ useTerminalPeeks } = await dom.load("/src/useTerminalPeeks.ts"));
});
after(async () => dom?.close());
const peer = { id: "mac", url: "https://mac.test", token: "t", name: "Mac", platform: "darwin" };
const sessions = [{ id: "t1", status: "running" }];

test("back from away, a dropped terminal preview reconnects at once instead of waiting out its backoff", async () => {
  made.length = 0;
  function Probe() {
    useTerminalPeeks(peer, sessions);
    return null;
  }
  const view = await dom.render(React.createElement(Probe));
  await settle();
  assert.equal(made.length, 1, "one stream per running terminal");

  // Away: the connection goes, and the retry is a long way off.
  dom.update(() => made[0].drop());
  await settle(60);
  assert.equal(made.length, 1, "nothing reconnects during the wait");

  // Back.
  dom.update(() => dom.document.dispatchEvent(new dom.window.Event("resume")));
  await settle(30);
  assert.equal(made.length, 2, "the preview is connected again on return");
  assert.match(made[1].sent[0], /"sessionId":"t1"/);

  // A preview that is still connected is left alone.
  dom.update(() => dom.document.dispatchEvent(new dom.window.Event("resume")));
  await settle(30);
  assert.equal(made.length, 2, "a live preview is never replaced");

  await view.unmount();
  assert.deepEqual(dom.errors, []);
});

test("preview detects a silent open socket and ignores a late close after reconnect", async t => {
  made.length = 0;
  function Probe() {
    useTerminalPeeks(peer, sessions);
    return null;
  }
  const view = await dom.render(React.createElement(Probe));
  t.after(() => view.unmount());
  await settle();
  const old = made[0];
  const snapshot = { data: JSON.stringify({ type: "snapshot", heartbeat: true, data: "hello" }) };
  old.onmessage(snapshot);
  dom.window.dispatchEvent(new dom.window.Event("online"));
  assert.equal(JSON.parse(old.sent.at(-1)).type, "ping");
  await dom.waitFor(() => made.length === 2, 5000);
  assert.equal(old.readyState, 3);
  const live = made[1];
  live.onmessage(snapshot);
  old.onclose({ code: 1006 });
  dom.window.dispatchEvent(new dom.window.Event("online"));
  live.onmessage({ data: JSON.stringify({ type: "pong" }) });
  await settle(3800);
  assert.equal(made.length, 2);
  live.drop(4001);
  dom.document.dispatchEvent(new dom.window.Event("resume"));
  await settle(30);
  assert.equal(made.length, 2, "no reconnect after access ended");
});
