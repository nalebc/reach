import test from "node:test";
import assert from "node:assert/strict";
import { startDom, settle } from "./dom/harness.mjs";

// Nov 29: after Reach restarted, the phone's live connection came back within
// seconds, but its status check kept waiting out its backoff (up to 30 s):
// "Reconnecting…" or the can't-reach page while the computer already answered.
// The live connection coming back retries the status check at once.

const peer = { id: "mac", name: "Mac", url: "https://reach.test", token: "fixture", platform: "darwin" };
const device = {
  id: "mac", name: "Mac", platform: "darwin", roots: [], memory: { total: 1, free: 1 },
  network: { connected: true, peers: [] },
  capabilities: { files: true, terminal: true, apps: true, screen: true },
};

test("the live connection coming back retries the computer's status at once, not after its backoff", async () => {
  let up = false;
  const asked = [];
  const routes = {
    "/api/device": () => {
      asked.push(Date.now());
      return up ? device : new Response(JSON.stringify({ error: "Reach is restarting." }), { status: 503, headers: { "Content-Type": "application/json" } });
    },
    "/api/terminals": () => [],
    "/api/terminals/desktop": () => ({ sessions: [] }),
    "/api/terminals/agents": () => ({ agents: [] }),
    "/api/handoffs": () => [],
    "/api/chats": () => [],
    "/api/codex": () => ({ sessions: [] }),
    "/api/activity": () => ({ activities: [] }),
    "/api/sessions": () => ({ sessions: [], errors: {} }),
    "/api/sessions/health": () => ({ agents: [] }),
    "/api/sessions/logos": () => ({ version: "1", logos: {} }),
    "/api/clients": () => ({ current: "me", clients: [] }),
    "/api/browser/agents": () => ({ agents: [], at: Date.now() }),
    "/api/agents/shortcuts": () => ({ shortcuts: [], running: null }),
    "/api/agents/services": () => ({ access: [] }),
  };
  const dom = await startDom({ mobile: true, routes });
  const original = globalThis.WebSocket;
  // The presence feed: opened at once, quiet until the computer is back.
  const presence = [];
  globalThis.WebSocket = class {
    constructor(url) {
      this.url = String(url);
      if (this.url.includes("/ws/presence")) presence.push(this);
      setTimeout(() => this.onopen?.(), 0);
    }
    send() {}
    close() {}
  };
  localStorage.setItem("reach.devices", JSON.stringify([peer]));
  localStorage.setItem("reach.active", peer.id);
  const { default: App } = await dom.load("/src/App.tsx");
  const view = await dom.render(dom.React.createElement(App));
  try {
    // The first check and its first retry (about a second later) both fail;
    // the next retry would come about two seconds after that.
    await dom.waitFor(() => asked.length >= 2, 5000);
    const before = asked.length;
    up = true;
    const back = Date.now();
    dom.update(() =>
      presence.at(-1).onmessage?.({ data: JSON.stringify({ type: "presence", devices: [], changes: {} }) }),
    );
    await dom.waitFor(() => asked.length > before, 5000);
    const waited = asked.at(-1) - back;
    assert.ok(waited < 400, `asked again ${waited} ms after the live connection came back`);
    await dom.waitFor(() => dom.document.querySelector(".main-content.page-overview"));
    await settle();
  } finally {
    await view.unmount();
    globalThis.WebSocket = original;
    await dom.close();
  }
});
