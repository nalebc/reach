import test from "node:test";
import assert from "node:assert/strict";
import { startDom, settle } from "./dom/harness.mjs";
import { cleanStall } from "../server/phone-stalls.mjs";

// Bug bash #4. Repeated taps on the live picture are by far the commonest
// report (1087 of 1824 by Dec 6) and said nothing about why the tap did
// nothing: the picture's age and whether control was ready are what tell a
// frozen page apart from a stale picture. src/Screen.tsx registers them
// while it is open; the computer keeps them (server/phone-stalls.mjs).
test("repeated taps on the live screen carry the picture's age and whether control was ready", async () => {
  const dom = await startDom({ mobile: true, routes: {} });
  let stop = () => {};
  try {
    const { watchStalls, reportScreen } = await dom.load("/src/stall-watch.ts");
    const sent = [];
    stop = watchStalls(async (reports) => (sent.push(...reports), "taken"), { page: () => "screen", route: () => "app" });
    const canvas = dom.window.document.createElement("canvas");
    canvas.className = "remote-canvas";
    dom.window.document.body.append(canvas);
    // jsdom has no elementFromPoint; a real phone's does, and gives the canvas.
    dom.window.document.elementFromPoint = () => canvas;
    const tap = async () => {
      const at = dom.window.performance.now();
      for (const type of ["pointerdown", "pointerup"]) {
        const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, "timeStamp", { value: at });
        Object.assign(event, { isPrimary: true, pointerType: "touch", clientX: 5, clientY: 5 });
        canvas.dispatchEvent(event);
      }
    };
    // No live screen open: a tap says nothing about a picture.
    for (let i = 0; i < 3; i++) await tap();
    await settle(700);
    const bare = sent.find((r) => r.kind === "repeat-taps");
    assert.ok(bare, "three taps are a repeat-taps report");
    assert.equal("frameAge" in bare, false);
    assert.equal("inputReady" in bare, false);
    // The live screen is open, its picture four seconds old, control ready.
    sent.length = 0;
    const off = reportScreen(() => ({ frameAge: 4200, controlling: true, inputReady: true }));
    for (let i = 0; i < 3; i++) await tap();
    await settle(700);
    const report = sent.find((r) => r.kind === "repeat-taps");
    assert.ok(report, "three taps are a repeat-taps report");
    assert.equal(report.frameAge, 4200);
    assert.equal(report.controlling, true);
    assert.equal(report.inputReady, true);
    assert.equal(report.target, "canvas.remote-canvas");
    // The computer keeps all three, and nothing else.
    const kept = cleanStall(report, Date.now());
    assert.equal(kept.frameAge, 4200);
    assert.equal(kept.controlling, true);
    assert.equal(kept.inputReady, true);
    // Open, but no picture has arrived yet: the age is left out rather than
    // sent as 0, which would read as a perfectly fresh picture.
    off();
    sent.length = 0;
    const none = reportScreen(() => ({ frameAge: null, controlling: true, inputReady: false }));
    for (let i = 0; i < 3; i++) await tap();
    await settle(700);
    const waiting = sent.find((r) => r.kind === "repeat-taps");
    assert.ok(waiting);
    assert.equal("frameAge" in waiting, false);
    assert.equal(waiting.inputReady, false);
    none();
    // The live screen closed: later taps say nothing about a picture again.
    sent.length = 0;
    for (let i = 0; i < 3; i++) await tap();
    await settle(700);
    assert.equal("frameAge" in (sent.find((r) => r.kind === "repeat-taps") || {}), false);
  } finally {
    stop();
    await dom.close();
  }
});

test("the computer refuses a made-up picture age and keeps the rest", () => {
  const base = { kind: "repeat-taps", ms: 4000, at: Date.now(), page: "screen", route: "app" };
  const kept = cleanStall({ ...base, frameAge: -1, controlling: "yes", inputReady: 1 }, Date.now());
  assert.equal("frameAge" in kept, false);
  assert.equal("controlling" in kept, false);
  assert.equal("inputReady" in kept, false);
  assert.equal(kept.kind, "repeat-taps");
  assert.equal(cleanStall({ ...base, frameAge: 1e12 }, Date.now()).frameAge, undefined);
  assert.equal(cleanStall({ ...base, frameAge: 4200.6 }, Date.now()).frameAge, 4201);
});
