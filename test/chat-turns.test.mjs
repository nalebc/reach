import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createTurns } from "../server/chat-providers/turns.mjs";
import { createAntigravitySessions } from "../server/agent-sessions/antigravity.mjs";
import { createReach } from "../server/index.mjs";
import { ALL_SCOPES } from "../server/core.mjs";

const id = "11111111-2222-4333-8444-555555555555";
const dir = t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "reach-turns-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
};
async function until(check) {
  for (let i = 0; i < 150 && !check(); ++i) await delay(20);
  assert.ok(check());
}

test("direct adapters serialize concurrent sends, persist edits and order, and pause uncertain delivery", async t => {
  const file = path.join(dir(t), "queue.json");
  const calls = [];
  let release;
  const adapter = {
    read: () => ({ session: { rev: 5, status: "idle" }, items: [] }),
    async send(key, opts) {
      calls.push(opts);
      if (calls.length === 1) await new Promise(resolve => { release = resolve; });
      if (opts.text === "edited") throw new Error("Delivery unknown");
    },
  };
  const key = "chat-test";
  let turns = createTurns(adapter, file);
  t.after(() => turns.close());
  const view = since => turns.live(key, since, new AbortController().signal);
  const first = turns.send(key, { text: "first" });
  const changed = view(5);
  const a = await turns.send(key, { text: "second" });
  assert.equal((await changed).outbox[0].id, a.messageId);
  const b = await turns.send(key, { text: "third", images: ["image"], model: "example" });
  turns.editQueued(null, key, b.messageId, "edited");
  turns.reorderQueued(null, key, [b.messageId, a.messageId]);
  turns.close();
  release();
  await first;
  turns = createTurns(adapter, file);
  await until(() => calls.length === 2);
  assert.deepEqual(calls[1], { text: "edited", model: "example", images: ["image"] });
  assert.equal((await view()).outbox[0].error, "Delivery unknown");
  turns.close();
  turns = createTurns(adapter, file);
  await delay(40);
  assert.equal(calls.length, 2);
  turns.cancelQueued(null, key, b.messageId);
  await until(() => calls.length === 3);
  assert.equal(calls[2].text, "second");
  assert.equal((await view()).queued, 0);
});

test("Gemini effort changes during a reply reach the queued CLI turn and health exposes quota windows", async t => {
  const root = dir(t);
  const runs = [];
  let usageReads = 0;
  const adapter = createAntigravitySessions({
    roots: [], home: root, agyBin: "agy",
    execFileImpl: async (_, args) => {
      if (args[0] === "models") return { stdout: "sample-high\tSample (High)\nsample-low\tSample (Low)" };
      assert.deepEqual(args, ["usage", "--json"]);
      usageReads++;
      return { stdout: JSON.stringify({ command: { data: { groups: [{ name: "Sample", buckets: [
        { id: "short", window: "5h", remaining_fraction: 0.25, reset_time: "2030-01-01T00:00:00Z" },
        { id: "long", window: "weekly", remaining_fraction: 0 },
        { id: "bad", window: "invalid" },
      ] }] } } }) };
    },
    spawnImpl(_, args) {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      runs.push({ child, args });
      queueMicrotask(() => child.stdout.write(JSON.stringify({ conversation_id: id }) + "\n"));
      return child;
    },
  });
  const reach = await createReach({
    roots: [root], dataDir: path.join(root, "data"), antigravitySessions: adapter,
    agentSessions: { health: async () => [], list: async () => ({ sessions: [] }) },
  });
  t.after(async () => { reach.server.close(); await reach.close(); });
  await new Promise(resolve => reach.server.listen(0, "127.0.0.1", resolve));
  const owner = reach.auth.issue("owner", ALL_SCOPES);
  async function request(route, body) {
    const res = await fetch(`http://127.0.0.1:${reach.server.address().port}/api/sessions${route}`, {
      headers: { Authorization: `Bearer ${owner.token}`, "Content-Type": "application/json" },
      method: body ? "POST" : "GET", body: JSON.stringify(body),
    });
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    return data;
  }
  const chat = "/antigravity/" + id;
  const { models } = await request("/models?agent=antigravity");
  assert.equal(models.length, 1);
  assert.deepEqual(models[0].efforts, ["low", "high"]);
  const { agents } = await request("/health");
  assert.deepEqual(agents[0].usage.windows.map(w => w.usedPercent), [75, 100]);
  assert.equal(agents[0].usage.windows[0].resetsAt, Date.UTC(2030, 0, 1));
  await request("/health");
  assert.equal(usageReads, 1);
  await request("", { agent: "antigravity", text: "first", model: "sample-high" });
  const before = await request(chat + "/live");
  const selection = await request(chat + "/model", { effort: "low" });
  assert.equal(selection.model, "sample-low");
  assert.notEqual((await request(chat + "/live")).version, before.version);
  assert.throws(() => adapter.setModel(id, { effort: "max" }), /available/);
  const message = await request(chat + "/messages", { text: "second" });
  assert.equal(message.queued, true);
  assert.equal((await request(chat + "/live")).outbox[0].id, message.messageId);
  assert.equal(runs.length, 1);
  runs[0].child.emit("close", 0);
  await until(() => runs.length === 2);
  const args = runs[1].args;
  assert.equal(args[args.indexOf("--model") + 1], "sample-low");
  assert.equal(args[args.indexOf("--effort") + 1], "low");
  runs[1].child.emit("close", 0);
  assert.equal((await request(chat + "/live")).queued, 0);
});

test("saved effort, mode and archive survive a restart without saving messages", t => {
  const root = dir(t);
  const log = path.join(root, id, ".system_generated", "logs");
  fs.mkdirSync(log, { recursive: true });
  fs.writeFileSync(path.join(log, "transcript.jsonl"), JSON.stringify({
    type: "PLANNER_RESPONSE", content: "transcript-only value", model: "sample-high", created_at: "2030-01-01T00:00:00Z",
  }));
  const options = { roots: [root], settingsFile: path.join(root, "preferences.json"), agyBin: "" };
  const original = createAntigravitySessions(options);
  original.setModel(id, { effort: "low" });
  original.setMode(id, { mode: "plan" });
  original.archive(id, true);
  const { session } = createAntigravitySessions(options).read(id);
  assert.equal(session.model, "sample-low");
  assert.equal(session.effort, "low");
  assert.equal(session.mode, "plan");
  assert.equal(session.archived, true);
  assert.ok(!fs.readFileSync(options.settingsFile, "utf8").includes("transcript-only value"));
});

test("Antigravity exposes exhausted quota as unusable, supports files, draft, rename, mode, and delete", async t => {
  const root = dir(t);
  const workspace = path.join(root, "project");
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "readme.md"), "hello\n");
  const log = path.join(root, "brains", id, ".system_generated", "logs");
  fs.mkdirSync(log, { recursive: true });
  fs.writeFileSync(path.join(log, "transcript.jsonl"), JSON.stringify({
    type: "USER_INPUT", source: "USER_EXPLICIT", content: "Inspect readme", created_at: "2030-01-01T00:00:00Z",
  }));
  const settingsFile = path.join(root, "settings.json");
  fs.writeFileSync(settingsFile, JSON.stringify({ version: 1, sessions: { [id]: { cwd: workspace } } }));
  let usageCalls = 0;
  const adapter = createAntigravitySessions({
    roots: [path.join(root, "brains")],
    home: root,
    settingsFile,
    agyBin: "agy",
    execFileImpl: async (_, args) => {
      if (args[0] === "usage") {
        usageCalls++;
        return {
          stdout: JSON.stringify({
            command: {
              data: {
                groups: [{
                  name: "Gemini",
                  buckets: [{ id: "short", window: "5h", remaining_fraction: 0, reset_time: "2030-01-01T05:00:00Z" }],
                }],
              },
            },
          }),
        };
      }
      return { stdout: "" };
    },
  });
  const reach = await createReach({
    roots: [root], dataDir: path.join(root, "data"), antigravitySessions: adapter,
    agentSessions: { health: async () => [], list: async () => ({ sessions: [] }) },
  });
  t.after(async () => { reach.server.close(); await reach.close(); });
  await new Promise(resolve => reach.server.listen(0, "127.0.0.1", resolve));
  const owner = reach.auth.issue("owner", ALL_SCOPES);
  async function api(route, method = "GET", body) {
    const res = await fetch(`http://127.0.0.1:${reach.server.address().port}/api/sessions${route}`, {
      headers: { Authorization: `Bearer ${owner.token}`, "Content-Type": "application/json" },
      method,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    return data;
  }
  const { agents } = await api("/health");
  assert.equal(agents[0].usable, false);
  assert.equal(agents[0].resetsAt, Date.UTC(2030, 0, 1, 5, 0, 0));
  assert.equal(usageCalls, 1);
  await api("/health?fresh=1");
  assert.equal(usageCalls, 2);

  const chat = "/antigravity/" + id;
  const { files } = await api(chat + "/files?q=read");
  assert.ok(files.some(f => f.name === "readme.md"));
  const read = adapter.read;
  adapter.read = () => ({ session: { cwd: "" }, items: [] });
  assert.deepEqual(await api(chat + "/files?q=read"), { files: [] });
  adapter.read = read;
  const lookup = () => fetch(`http://127.0.0.1:${reach.server.address().port}/api/sessions${chat}/files?q=read`, {
    headers: { Authorization: `Bearer ${owner.token}` },
  });
  for (let i = 2; i < 180; i++) {
    const response = await lookup();
    assert.equal(response.status, 200);
    await response.json();
  }
  assert.equal((await lookup()).status, 429);
  assert.deepEqual(await api(chat + "/draft", "POST", { text: "hello" }), { synced: false, supported: false });
  assert.equal((await api(chat + "/rename", "POST", { title: "Renamed Chat" })).title, "Renamed Chat");
  assert.equal((await api(chat + "/mode", "POST", { mode: "plan" })).mode, "plan");
  assert.equal((await api(chat, "DELETE")).deleted, true);
  assert.equal(adapter.list().length, 0);
});
