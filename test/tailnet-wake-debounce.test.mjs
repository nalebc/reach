import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { startDom } from "./dom/harness.mjs";

// One return from the lock screen asks the page's Tailscale node to wake from
// four places at once (start.ts, owner-connection.ts, app-watch.ts,
// browser-node.ts). Each wake drops every connection through the relay, so
// the later asks tore down the relay that the first had just brought back
// (bug bash, Dec 6).
let dom, transport;
before(async () => {
  dom = await startDom();
  transport = await dom.load("/src/tailnet-transport.ts");
});
after(async () => dom?.close());

const fakeNode = (wakes) => ({
  status: () => ({ self: { state: "Running" }, peers: [] }),
  wake: () => wakes.push(Date.now()),
});

test("the relay answers the first wake of a return and lets the rest of that moment go by", () => {
  const wakes = [];
  const node = fakeNode(wakes);
  let clock = 1000;
  transport.debounceWake(node, () => clock);

  node.wake();
  assert.equal(wakes.length, 1, "the first ask wakes the relay");
  node.wake();
  node.wake();
  node.wake();
  assert.equal(wakes.length, 1, "three more in the same moment are let go by");

  clock += transport.WAKE_QUIET_MS - 1;
  node.wake();
  assert.equal(wakes.length, 1, "still recovering");

  clock += 2;
  node.wake();
  assert.equal(wakes.length, 2, "a later return wakes it again");
});

// A return and a changed network are two reasons to repair, and the second
// must be heard while the first is still settling: a phone that comes back
// and then joins Wi-Fi had its relay left on the network it woke on.
test("a changed network is heard in the quiet moment after a return, and each reason keeps its own", () => {
  const woken = [];
  const node = {
    status: () => ({ self: { state: "Running" }, peers: [] }),
    wake: (trigger) => woken.push(trigger),
  };
  let clock = 1000;
  transport.debounceWake(node, () => clock);

  node.wake("return");
  node.wake("return");
  assert.deepEqual(woken, ["return"], "one return, however many events deliver it");
  node.wake("network");
  assert.deepEqual(woken, ["return", "network"], "the network's own reason is still heard");
  node.wake("network");
  assert.deepEqual(woken, ["return", "network"], "its repeats go by too");

  clock += transport.WAKE_QUIET_MS + 1;
  node.wake("return");
  node.wake("network");
  assert.deepEqual(woken, ["return", "network", "return", "network"]);
  // No reason given is a return, as every caller before this one meant.
  clock += transport.WAKE_QUIET_MS + 1;
  node.wake();
  assert.equal(woken.at(-1), "return");
});

test("a node that cannot wake, or is already debounced, is left as it is", () => {
  // Older companions and test fixtures have no wake at all.
  const plain = { status: () => ({ self: { state: "Running" }, peers: [] }) };
  assert.doesNotThrow(() => transport.debounceWake(plain));
  assert.equal(plain.wake, undefined);

  // Installing the node debounces it once; asking again never stacks wrappers.
  const wakes = [];
  const node = fakeNode(wakes);
  let clock = 0;
  transport.debounceWake(node, () => clock);
  const wrapped = node.wake;
  transport.debounceWake(node, () => clock);
  assert.equal(node.wake, wrapped, "wrapped once, however many times it is installed");
  node.wake();
  clock += 10;
  node.wake();
  assert.equal(wakes.length, 1);
});
