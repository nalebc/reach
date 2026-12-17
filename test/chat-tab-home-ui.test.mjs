import test from "node:test";
import assert from "node:assert/strict";
import { startDom, settle } from "./dom/harness.mjs";

// The Chat tab on the phone, through the real workspace (src/App.tsx): tapping
// it again returns from an open chat to that app's list, and a notification's
// Open request opens its chat even when Chat is the page already open.
const peer = { id: "mac", name: "Mac", url: "https://reach.test", token: "fixture", platform: "darwin" };
const CHAT = "0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee";
const session = {
  agent: "codex", id: CHAT, title: "Weekend plans", cwd: "/work/app", branch: "main", origin: "app", inApp: true,
  updatedAt: Date.now(), createdAt: Date.now(), status: "idle", preview: "", archived: false, model: "gpt-6-astra",
};
const routes = (extra = {}) => ({
  "/api/device": () => ({
    id: "mac", name: "Mac", platform: "darwin", roots: [], memory: { total: 1, free: 1 },
    network: { connected: true, peers: [] },
    capabilities: { files: true, terminal: true, apps: true, screen: true },
  }),
  "/api/terminals": () => [],
  "/api/codex": () => ({ sessions: [] }),
  "/api/handoffs": () => [],
  "/api/chats": () => [],
  "/api/terminals/desktop": () => ({ sessions: [] }),
  "/api/terminals/agents": () => ({ agents: [] }),
  "/api/activity": () => ({ activities: [] }),
  "/api/sessions": () => ({ sessions: [session], errors: {} }),
  "/api/sessions/health": () => ({ agents: [{ agent: "codex", name: "Codex", installed: true, signedIn: true, usable: true, supported: true }] }),
  "/api/sessions/logos": () => ({ version: "1", logos: {} }),
  "/api/sessions/models": () => ({ models: [], modes: [], mode: null }),
  "/api/sessions/commands": () => ({ commands: [] }),
  [`/api/sessions/codex/${CHAT}`]: () => ({ session, items: [] }),
  [`/api/sessions/codex/${CHAT}/live`]: async () => (await settle(60), { version: 1, status: "idle", error: null, prompts: [], streaming: "", activity: null, items: 0 }),
  "/api/clients": () => ({ current: "me", clients: [] }),
  "/api/browser/agents": () => ({ agents: [], at: Date.now() }),
  "/api/agents/shortcuts": () => ({ shortcuts: [], running: null }),
  "/api/agents/services": () => ({ access: [] }),
  ...extra,
});

async function workspace(extra = {}) {
  const dom = await startDom({ mobile: true, routes: routes(extra) });
  const socket = globalThis.WebSocket;
  globalThis.WebSocket = class { close() {} send() {} };
  // jsdom has no modal dialogs; the bell's panel opens in one.
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  dom.window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  localStorage.setItem("reach.devices", JSON.stringify([peer]));
  localStorage.setItem("reach.active", peer.id);
  localStorage.setItem("reach.chatAgent", "codex");
  sessionStorage.setItem("reach.place", JSON.stringify({ peer: peer.id, page: "sessions" }));
  const { default: App } = await dom.load("/src/App.tsx");
  const view = await dom.render(dom.React.createElement(App));
  const $ = (selector) => dom.document.querySelector(selector);
  const button = (label) =>
    [...dom.document.querySelectorAll("button")].find(
      (b) => b.getAttribute("aria-label") === label || (b.querySelector("strong")?.textContent || b.textContent).trim() === label,
    );
  const close = async () => {
    await view.unmount();
    globalThis.WebSocket = socket;
    await dom.close();
  };
  return { dom, $, button, close };
}

test("the Chat tab returns from an open chat and reopens the selected app's list", async () => {
  const { dom, $, button, close } = await workspace();
  try {
    await dom.waitFor(() => button("Weekend plans"));
    assert.equal($(".as-page"), null, "on Chat's list");
    dom.update(() => button("Weekend plans").click());
    await dom.waitFor(() => $(".as-page"));
    const at = dom.window.history.state.reach.i;
    // Settings and back: the same chat, at the same entry, not a new one.
    $(".workspace-settings").click();
    await dom.waitFor(() => $(".page-settings"));
    $(".workspace-back").click();
    await dom.waitFor(() => $(".as-page"));
    await settle();
    assert.equal(dom.window.history.state.reach.i, at, "Settings restores the same chat entry");
    assert.match($(".as-title").textContent, /Weekend plans/);
    // The Chat tab, tapped while that chat is open: its list.
    $('.mobile-nav [aria-label="Chats"]').click();
    await dom.waitFor(() => !$(".as-page") && button("Weekend plans"));
    assert.equal(localStorage.getItem("reach.chatAgent"), "codex", "keeps the chosen app");
    assert.deepEqual(dom.errors, []);
  } finally { await close(); }
});

// A notification's Open request from the Chat tab opens that chat. Before,
// going to Chat while on Chat reset it to its list, dropping the chat the
// notification had just asked for.
test("Open request on a notification opens its chat even when Chat is already open", async () => {
  const { dom, $, button, close } = await workspace({
    "/api/notifications": () => ({
      items: [{
        id: "chat:codex:1", source: "codex", sender: "Codex", icon: "codex", kind: "permission",
        title: "Permission needed", revision: "d".repeat(64), actions: [],
        target: { page: "sessions", agent: "codex", id: CHAT },
      }],
      unavailable: [],
    }),
  });
  try {
    await dom.waitFor(() => button("Weekend plans") && $(".notification-count"));
    assert.equal($(".as-page"), null, "on Chat's list");
    $(".notification-bell").click();
    await dom.waitFor(() => button("Open request"));
    button("Open request").click();
    await dom.waitFor(() => $(".as-page"));
    // A notification opened from Home has Home directly underneath it.
    $('.mobile-nav [aria-label="Home"]').click();
    await dom.waitFor(() => $(".page-overview"));
    $(".notification-bell").click();
    await dom.waitFor(() => button("Open request"));
    button("Open request").click();
    await dom.waitFor(() => $(".as-page"));
    await settle();
    assert.equal(dom.window.history.state.reach.i, 1);
    $('.as-page [aria-label="Back to previous view"]').click();
    await dom.waitFor(() => $(".page-overview"));
    assert.equal(dom.window.history.state.reach.i, 0);
    assert.deepEqual(dom.errors, []);
  } finally { await close(); }
});

test("returning Home preserves the current terminal through an outage and an old pre-sleep list", async () => {
  const initial = Promise.withResolvers();
  const terminal = name => [{ id: name, name, cwd: "/work", status: "running", createdAt: new Date().toISOString() }];
  let state = "sleep", calls = 0;
  const { dom, $, close } = await workspace({
    "/api/terminals": async () => {
      calls++;
      if (state === "sleep") return initial.promise;
      if (state === "offline") throw TypeError("offline");
      return terminal("After wake");
    },
  });
  try {
    await dom.waitFor(() => calls > 0);
    $('.mobile-nav [aria-label="Home"]').click();
    await dom.waitFor(() => $(".page-overview"));
    state = "online";
    dom.document.dispatchEvent(new dom.window.Event("resume"));
    await dom.waitFor(() => $(".home-recent")?.textContent.includes("After wake"));
    initial.resolve(terminal("Before sleep"));
    await settle(350);
    assert.ok($(".home-recent")?.textContent.includes("After wake"), "old list cannot replace the new one");
    state = "offline";
    const before = calls;
    dom.document.dispatchEvent(new dom.window.Event("resume"));
    await dom.waitFor(() => calls > before);
    await settle(100);
    assert.ok($(".home-recent")?.textContent.includes("After wake"), "a failed list isn't a closed terminal");
  } finally { initial.resolve([]); await close(); }
});
