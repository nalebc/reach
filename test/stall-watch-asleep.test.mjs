import test from "node:test";
import assert from "node:assert/strict";
import { startDom, settle } from "./dom/harness.mjs";

// Nov 29: Screen reported "stalls" of 35 s to 30 min, none with a late tap:
// the phone asleep or locked without the page being told, not a freeze.
// A short gap still is one.
test("a gap of half a minute or more is the phone asleep, not a stall; a short one is a stall", async () => {
  const dom = await startDom({ mobile: true, routes: {} });
  let stop = () => {};
  try {
    const { watchStalls } = await dom.load("/src/stall-watch.ts");
    let clock = 0;
    const sent = [];
    stop = watchStalls(
      async (reports) => (sent.push(...reports), "taken"),
      { page: () => "screen", route: () => "app" },
      () => clock,
    );
    const step = async (ms) => {
      clock += ms;
      await settle(260); // one tick of the watcher
    };
    await step(200);
    await step(45_000);
    await settle(700);
    assert.deepEqual(sent.filter((r) => r.kind === "stall"), [], "asleep: not a stall");
    await step(200);
    await step(2_000);
    await settle(700);
    const stalls = sent.filter((r) => r.kind === "stall");
    assert.equal(stalls.length, 1, "a two-second gap is a stall");
    assert.ok(stalls[0].ms >= 1500 && stalls[0].ms < 3000);
  } finally {
    stop();
    await dom.close();
  }
});

test("the first foreground tick measures work after resume, excluding time asleep", async () => {
  const dom = await startDom({ mobile: true, routes: {} });
  let clock = 0;
  const sent = [];
  const { watchStalls } = await dom.load("/src/stall-watch.ts");
  const stop = watchStalls(async reports => (sent.push(...reports), "taken"),
    { page: () => "overview", route: () => "app" }, () => clock);
  try {
    await settle(250);
    document.dispatchEvent(new dom.window.Event("freeze"));
    clock += 60_000;
    document.dispatchEvent(new dom.window.Event("resume"));
    clock += 2500;
    await settle(950);
    assert.deepEqual(sent.filter(r => r.kind === "stall").map(r => r.ms), [2300]);
  } finally {
    stop();
    await dom.close();
  }
});
