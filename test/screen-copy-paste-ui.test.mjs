import test, { before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { startDom, settle } from "./dom/harness.mjs";

// "When copy pasting from laptop it is hard, I need to make multiple clicks"
// (2026-12-02). Copy was in the options menu, and on a phone the bar's Paste
// was hidden and always read the phone (Safari's Paste prompt) though most
// pastes are the Mac's own. Now Copy shows in the bar once text is selected
// and copies on the Mac (a real ⌘C) and the phone at once; Paste is the
// Mac's ⌘V, and brings the phone's text only after coming back from another
// app.
const peer = { id: "mac", name: "Mac", url: "https://reach.test", token: "t", platform: "darwin" };
const device = {
  id: "mac", name: "Mac", platform: "darwin", arch: "arm64", release: "25.0", roots: [],
  memory: { total: 1, free: 1 }, uptime: 1, network: { connected: true, peers: [] },
  capabilities: { files: true, terminal: true, apps: true, screen: true, codex: false },
};
let dom, React, Screen, computer;
// This phone's clipboard, and the Mac's (⌘C puts the selection there).
const phone = { text: "", reads: 0 };
const mac = { clipboard: "", selection: "" };
before(async () => {
  dom = await startDom({
    mobile: true,
    fakes: {
      "src/useRemoteScreen.ts": "test/dom/fakes/remote-screen.mjs",
      "src/useDesktopInput.ts": "test/dom/fakes/desktop-input.mjs",
      "src/DesktopSurface.tsx": "test/dom/fakes/desktop-surface-props.mjs",
    },
    routes: {
      "/api/screen/control": (init) => ({ enabled: JSON.parse(init.body).enabled }),
      "/api/screen/displays": () => ({ displays: [{ id: "primary", name: "Built-in", primary: true, width: 1470, height: 956, x: 0, y: 0 }] }),
    },
  });
  React = dom.React;
  dom.window.HTMLDialogElement.prototype.showModal ??= function () { this.setAttribute("open", ""); };
  dom.window.HTMLDialogElement.prototype.close ??= function () { this.removeAttribute("open"); };
  Object.defineProperty(dom.window.navigator, "clipboard", {
    configurable: true,
    value: {
      readText: async () => (phone.reads++, phone.text),
      writeText: async (text) => void (phone.text = text),
      write: async ([item]) => {
        const blob = await item.items["text/plain"];
        phone.text = await blob.text();
      },
    },
  });
  globalThis.ClipboardItem = class { constructor(items) { this.items = items; } };
  ({ default: Screen } = await dom.load("/src/Screen.tsx"));
  ({ computer } = await dom.load("/test/dom/fakes/computer.mjs"));
});
after(() => {
  delete globalThis.ClipboardItem;
  return dom?.close();
});
const macReplies = () => ({
  "selection-peek": () => ({ state: mac.selection ? "text" : "none" }),
  "clipboard-read": () => ({ text: mac.clipboard }),
  key: (a) => {
    if (a.key === "c" && mac.selection) mac.clipboard = mac.selection;
    return {};
  },
});
beforeEach(() => {
  dom.errors.length = 0;
  computer.reset();
  computer.surface = null;
  Object.assign(computer.replies, macReplies());
  Object.assign(phone, { text: "", reads: 0 });
  Object.assign(mac, { clipboard: "", selection: "" });
});
const $ = (s) => dom.document.querySelector(s);
const bar = () => $('[role="toolbar"][aria-label="Screen controls"]');
const button = (label) => bar()?.querySelector(`[aria-label="${label}"]`);
const labels = () => [...bar().querySelectorAll("button")].map((b) => b.getAttribute("aria-label"));
const sent = (type) => computer.actions.filter((a) => a.type === type);
const keys = () => sent("key").map((a) => `${a.modifiers.join("+")}+${a.key}`);
async function controlled() {
  const view = await dom.render(
    React.createElement(Screen, { peer, device, changes: '{"control":"a"}', toast: () => {}, onChanged: () => {} }),
  );
  await dom.waitFor(() => button("Control"));
  button("Control").click();
  await dom.waitFor(() => button("Stop") && computer.surface?.onSelect);
  return view;
}
const select = async () => {
  computer.surface.onSelect();
  await settle(260);
};
const awayAndBack = async () => {
  for (const hidden of [true, false]) {
    Object.defineProperty(dom.document, "hidden", { configurable: true, get: () => hidden });
    dom.document.dispatchEvent(new dom.window.Event("visibilitychange"));
    await settle();
  }
  // Leaving ends control; take it again.
  await dom.waitFor(() => button("Control"));
  button("Control").click();
  await dom.waitFor(() => button("Stop") && computer.surface?.onSelect);
};

test("selecting text shows Copy; one tap copies on the Mac and the phone", async () => {
  const view = await controlled();
  assert.ok(!labels().includes("Copy"), "nothing selected yet: no Copy");
  assert.ok(labels().includes("Paste"), "Paste is in the bar on a phone");
  mac.selection = "hello world";
  await select();
  assert.deepEqual(labels().slice(0, 4), ["Stop", "Open phone keyboard", "Copy", "Paste"]);
  button("Copy").click();
  await dom.waitFor(() => phone.text === "hello world");
  assert.deepEqual(keys(), ["meta+c"], "a real ⌘C: the Mac can paste it too");
  assert.equal(mac.clipboard, "hello world");
  await dom.waitFor(() => !labels().includes("Copy"));
  // The caption follows the clipboard write; a slow runner sees it a beat later.
  await dom.waitFor(() => $(".simple-screen-caption")?.textContent === "Copied");
  // A tap anywhere else forgets the selection.
  await select();
  assert.ok(labels().includes("Copy"));
  computer.surface.onInteraction(false);
  await settle();
  assert.ok(!labels().includes("Copy"));
  await view.unmount();
  assert.deepEqual(dom.errors, []);
});

test("checking for a selection never presses ⌘C, and shows Copy only when it may be there", async () => {
  const view = await controlled();
  await select();
  assert.ok(!labels().includes("Copy"), "a dragged window selects nothing");
  computer.replies["selection-peek"] = () => ({ state: "secure" });
  await select();
  assert.ok(!labels().includes("Copy"), "a password field");
  computer.replies["selection-peek"] = () => ({ state: "unknown" });
  await select();
  assert.ok(labels().includes("Copy"), "an app that doesn't say");
  // The app updates its selection just after the mouse-up.
  let asked = 0;
  computer.replies["selection-peek"] = () => ({ state: ++asked > 1 ? "text" : "none" });
  await select();
  assert.ok(labels().includes("Copy"));
  assert.equal(asked, 2);
  assert.deepEqual(keys(), []);
  await view.unmount();
  assert.deepEqual(dom.errors, []);
});

test("Copy with nothing selected leaves both clipboards alone and says so", async () => {
  mac.clipboard = "older Mac text";
  phone.text = "phone text";
  const view = await controlled();
  // Copy shown (an app that doesn't say), but the selection is gone by the tap.
  computer.replies["selection-peek"] = () => ({ state: "unknown" });
  await select();
  computer.replies["selection-peek"] = () => ({ state: "none" });
  button("Copy").click();
  await dom.waitFor(() => /Nothing is selected on your Mac/.test(dom.document.body.textContent));
  assert.equal(phone.text, "phone text");
  assert.deepEqual(keys(), []);
  await view.unmount();
  assert.deepEqual(dom.errors, []);
});

test("Paste is the Mac's own ⌘V: no phone read, no clipboard overwrite", async () => {
  phone.text = "old phone text";
  const view = await controlled();
  button("Paste").click();
  await settle();
  assert.deepEqual(keys(), ["meta+v"]);
  assert.equal(phone.reads, 0, "no Safari Paste prompt");
  assert.deepEqual(sent("clipboard-write"), []);
  await view.unmount();
  assert.deepEqual(dom.errors, []);
});

test("back from another app, Paste brings the phone's text once", async () => {
  const view = await controlled();
  await awayAndBack();
  phone.text = "copied on iPhone";
  assert.ok(labels().includes("Paste from your phone"));
  button("Paste from your phone").click();
  await dom.waitFor(() => keys().length);
  assert.deepEqual(sent("clipboard-write").map((a) => a.text), ["copied on iPhone"]);
  assert.deepEqual(keys(), ["meta+v"]);
  // Then Paste is the Mac's again.
  await dom.waitFor(() => labels().includes("Paste"));
  button("Paste").click();
  await settle();
  assert.equal(phone.reads, 1);
  assert.equal(sent("clipboard-write").length, 1);
  await view.unmount();
  assert.deepEqual(dom.errors, []);
});

test("back without copying anything new: the Mac clipboard is left alone", async () => {
  const view = await controlled();
  mac.selection = "from the Mac";
  await select();
  button("Copy").click();
  await dom.waitFor(() => phone.text === "from the Mac");
  // Lock and unlock, Control Center…: the phone still has Reach's own copy.
  await awayAndBack();
  computer.actions.length = 0;
  button("Paste from your phone").click();
  await dom.waitFor(() => keys().length);
  assert.deepEqual(sent("clipboard-write"), []);
  assert.deepEqual(keys(), ["meta+v"]);
  await view.unmount();
  assert.deepEqual(dom.errors, []);
});
