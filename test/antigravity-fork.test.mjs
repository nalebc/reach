import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createReach } from "../server/index.mjs";
import { ALL_SCOPES } from "../server/core.mjs";

// Forking an Antigravity chat into another app. Antigravity's transcripts
// carry no project folder (cwd "" on every real chat) and the phone's fork
// request never sends one, so the old direct path refused every fork into
// Claude Code or Codex with "Choose a folder.". It also ignored the picked
// message, refused OpenClaw (which the picker offers) and pasted only the
// last 24 messages as a new prompt instead of a native fork.
const AG = "4f1c2a9e-7d3b-4c8e-9a51-0b6e2d7f3c84";
const items = [
  { id: "ag-u-0", role: "user", kind: "text", text: "Redesign the chat list", at: 1 },
  { id: "ag-t-1", role: "assistant", kind: "thinking", text: "private reasoning", status: "done", at: 2 },
  { id: "ag-a-1", role: "assistant", kind: "text", text: "Here is a plan.", status: "done", at: 3 },
  { id: "ag-u-2", role: "user", kind: "text", text: "Go with option B", at: 4 },
  { id: "ag-a-3", role: "assistant", kind: "text", text: "Done with B.", status: "done", at: 5 },
];
// The reader pages like the real one (at most `limit` items, newest last).
const fakeAntigravity = (all = items) => ({
  list: () => [{ agent: "antigravity", id: AG, title: "Redesign", cwd: "", updatedAt: 5 }],
  read(id, { limit = 200, before } = {}) {
    if (id !== AG) throw Object.assign(new Error("Antigravity conversation not found."), { status: 404 });
    const end = before != null ? Number(before) : all.length;
    const start = Math.max(0, end - limit);
    return { session: { agent: "antigravity", id: AG, title: "Redesign", cwd: "" }, items: all.slice(start, end), before: start > 0 ? String(start) : null };
  },
  hasCli: () => true,
});

async function reachWith(overrides) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "reach-ag-fork-"));
  const reach = await createReach({ roots: [root], dataDir: path.join(root, ".reach"), ...overrides });
  await new Promise((r) => reach.server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${reach.server.address().port}`;
  const owner = reach.auth.issue("owner", ALL_SCOPES);
  const post = (route, body) =>
    fetch(`${url}${route}`, { method: "POST", headers: { Authorization: `Bearer ${owner.token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const close = async () => {
    reach.server.close();
    await reach.close?.();
    fs.rmSync(root, { recursive: true, force: true });
  };
  return { post, close };
}

test("forking an Antigravity chat into Claude Code, Codex or OpenClaw (as the phone asks: no folder) goes to the native fork", async () => {
  const calls = [];
  const agentSessions = {
    list: async () => ({ sessions: [], errors: {} }),
    fork: async (agent, id, opts) => (calls.push(["fork", agent, id, opts.to, opts.through]), { agent: opts.to, id: "new-1" }),
    move: async (agent, id, opts) => (calls.push(["move", agent, id, opts.to]), { agent: opts.to, id: "new-2" }),
    start: async () => assert.fail("a fork must not start a fresh chat with a pasted transcript"),
  };
  const { post, close } = await reachWith({ agentSessions, antigravitySessions: fakeAntigravity() });
  try {
    for (const to of ["claude", "codex", "openclaw"]) {
      const res = await post(`/api/sessions/antigravity/${AG}/fork`, { to });
      assert.equal(res.status, 200, `fork to ${to}: ${await res.clone().text()}`);
      assert.deepEqual(await res.json(), { agent: to, id: "new-1" });
    }
    const through = await post(`/api/sessions/antigravity/${AG}/fork`, { to: "claude", through: "ag-a-1" });
    assert.equal(through.status, 200);
    const moved = await post(`/api/sessions/antigravity/${AG}/move`, { to: "claude" });
    assert.equal(moved.status, 200);
    // An API chat (no folder either) failed the same way.
    const api = await post(`/api/sessions/api/abc-123/fork`, { to: "claude" });
    assert.equal(api.status, 200, await api.clone().text());
    assert.deepEqual(calls.splice(5), [["fork", "api", "abc-123", "claude", null]]);
    assert.deepEqual(calls, [
      ["fork", "antigravity", AG, "claude", null],
      ["fork", "antigravity", AG, "codex", null],
      ["fork", "antigravity", AG, "openclaw", null],
      ["fork", "antigravity", AG, "claude", "ag-a-1"],
      ["move", "antigravity", AG, "claude"],
    ]);
  } finally {
    await close();
  }
});

test("forking into Antigravity from a picked message carries the chat only up to that message", async () => {
  const started = [];
  const antigravity = { ...fakeAntigravity(), start: async (o) => (started.push(o), { threadId: "11111111-2222-4333-8444-000000000000" }) };
  const { post, close } = await reachWith({ agentSessions: { list: async () => ({ sessions: [], errors: {} }) }, antigravitySessions: antigravity });
  try {
    const res = await post(`/api/sessions/antigravity/${AG}/fork`, { to: "antigravity", through: "ag-a-1" });
    assert.equal(res.status, 200, await res.clone().text());
    assert.match(started[0].text, /Here is a plan\./);
    assert.doesNotMatch(started[0].text, /option B|Done with B/);
    const missing = await post(`/api/sessions/antigravity/${AG}/fork`, { to: "antigravity", through: "nope" });
    assert.equal(missing.status, 404);
  } finally {
    await close();
  }
});

test("an Antigravity chat forks natively into Codex: its whole history, no thinking, in the home folder", async () => {
  const { createAgentSessions } = await import("../server/agent-sessions/index.mjs");
  const { createCodexLive } = await import("../server/agent-sessions/codex-live.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reach-ag-native-"));
  const NEW = "0199ffff-bbbb-7ccc-8ddd-eeeeeeeeeeee";
  const calls = [];
  const daemon = {
    async rpc(method, params) {
      calls.push([method, params]);
      if (method === "thread/fork") calls.archive = fs.readFileSync(params.path, "utf8");
      return { "model/list": { data: [{ id: "gpt-6-astra", isDefault: true }] }, "thread/fork": { thread: { id: NEW } } }[method] ?? {};
    },
    onNotification() {},
    onRequest() {},
    onClose() {},
    close() {},
  };
  // More items than one page of the reader: the fork must carry them all.
  const many = Array.from({ length: 620 }, (_, n) => ({ id: `ag-${n}`, role: n % 2 ? "assistant" : "user", kind: "text", text: `message ${n}`, at: n + 1 }));
  const ag = fakeAntigravity([...items, ...many]);
  const sessions = createAgentSessions({
    daemon,
    codexLive: createCodexLive({ daemon }),
    codex: { read: async (id) => ({ session: { agent: "codex", id, title: "", cwd: "/work", status: "idle" }, items: [], before: null }), list: async () => [], health: async () => ({ agent: "codex", signedIn: true }) },
    claude: { list: async () => [], starts: async () => [], health: async () => ({ agent: "claude", signedIn: true }) },
    live: async () => new Map(),
    detect: async () => [],
    dataDir: dir,
    sources: { antigravity: { history: async (id) => (await import("../server/agent-sessions/antigravity.mjs")).wholeChat(ag, id) } },
  });
  try {
    assert.deepEqual(await sessions.fork("antigravity", AG, { to: "codex" }), { agent: "codex", id: NEW });
    const fork = calls.find(([m]) => m === "thread/fork")[1];
    assert.equal(fork.cwd, os.homedir());
    const said = calls.archive.trim().split("\n").map(JSON.parse).filter((e) => e.type === "response_item").map((e) => e.payload.content[0].text);
    assert.equal(said[0], "Redesign the chat list");
    assert.ok(said.includes("message 0") && said.includes("message 619"), "every page carried");
    assert.ok(!said.some((t) => t.includes("private reasoning")), "thinking is not exported as spoken text");
    assert.equal(said.at(-1), "Continued with Codex · earlier messages are from Antigravity");
  } finally {
    sessions.close?.();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
