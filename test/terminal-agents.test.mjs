import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createReach } from "../server/index.mjs";
import { ALL_SCOPES } from "../server/core.mjs";

test("new terminals start only server-known agents, never client commands", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "reach-agents-test-"));
  const asked = [];
  const reach = await createReach({
    roots: [root],
    dataDir: path.join(root, ".reach"),
    agentCommand: async (name) => {
      asked.push(name);
      return name === "codex" ? "echo codex-started" : null;
    },
  });
  await new Promise((r) => reach.server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${reach.server.address().port}`;
  const owner = reach.auth.issue("owner", ALL_SCOPES);
  const call = async (route, body, method = body ? "POST" : "GET") => {
    const r = await fetch(url + route, {
      method,
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json() };
  };
  try {
    assert.deepEqual((await call("/api/terminals/agents")).body, {
      agents: ["codex"],
    });
    for (const run of ["rm -rf ~", "toString", "__proto__", 1, { codex: 1 }])
      assert.equal(
        (await call("/api/terminals", { root: 0, run })).status,
        400,
        `run ${JSON.stringify(run)} must be rejected`,
      );
    const missing = await call("/api/terminals", { root: 0, run: "claude" });
    assert.equal(missing.status, 404);
    assert.match(missing.body.error, /Claude Code isn't installed/);
    const started = await call("/api/terminals", { root: 0, run: "codex" });
    assert.equal(started.status, 200);
    assert.equal(started.body.name, "Codex");
    await call(`/api/terminals/${started.body.id}`, undefined, "DELETE");
    const plain = await call("/api/terminals", { root: 0 });
    assert.equal(plain.status, 200);
    await call(`/api/terminals/${plain.body.id}`, undefined, "DELETE");
  } finally {
    reach.server.close();
    await reach.close?.();
    // ConPTY may release its final directory handles just after shell exit.
    // Retry only transient filesystem errors, and still fail on a leaked handle.
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("a chat's play button: its command is typed into a new terminal in the chat's folder, which must be shared", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "reach-run-test-"));
  const project = path.join(root, "project");
  await fs.mkdir(project);
  const reach = await createReach({ roots: [root], dataDir: path.join(root, ".reach") });
  await new Promise((r) => reach.server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${reach.server.address().port}`;
  const owner = reach.auth.issue("owner", ALL_SCOPES);
  const call = async (route, body, method = body ? "POST" : "GET") => {
    const r = await fetch(url + route, {
      method,
      headers: { Authorization: `Bearer ${owner.token}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json() };
  };
  try {
    // Text only, one at a time with an agent never, and only shared folders.
    for (const input of ["", "   ", 5, "echo hi\u0007", "x".repeat(8001)])
      assert.equal((await call("/api/terminals", { cwd: project, input })).status, 400, JSON.stringify(input).slice(0, 20));
    assert.equal((await call("/api/terminals", { cwd: project, input: "ls", run: "codex" })).status, 400);
    assert.equal((await call("/api/terminals", { cwd: os.homedir() === root ? "/" : path.dirname(root), input: "ls" })).status, 403);
    assert.equal((await call("/api/terminals", { cwd: "project", input: "ls" })).status, 403, "a full path only");
    // A prompt redraw can evict output from the two-line Home preview.
    // Check the effect of exactly one command in the requested directory.
    const input = `node -e "require('fs').appendFileSync('result.txt',String(40+2));console.log('ran-'+(40+2))"`;
    const started = await call("/api/terminals", { cwd: project, input });
    assert.equal(started.status, 200);
    const result = path.join(project, "result.txt");
    let output = "";
    const session = reach.terminals.get(started.body.id);
    for (let i = 0; i < 100 && (!output || !session.buffer.includes("ran-42")); i++) {
      await new Promise((r) => setTimeout(r, 100));
      try { output = await fs.readFile(result, "utf8"); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    assert.equal(output, "42", "the shell must compute the result in the shared project");
    assert.ok(session.buffer.includes("ran-42"), "the computed result must reach the terminal");
    const list = (await call("/api/terminals")).body;
    assert.ok(list.some(t => t.id === started.body.id));
    await call(`/api/terminals/${started.body.id}`, undefined, "DELETE");
    // No folder (OpenClaw, a Gemini chat Reach can't place): the home
    // folder, which this Reach doesn't share.
    if (!os.homedir().startsWith(root))
      assert.equal((await call("/api/terminals", { input: "ls" })).status, 403);
  } finally {
    reach.server.close();
    await reach.close?.();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("ConPTY startup holds the first command through console setup and releases it once", async () => {
  const { firstTerminalWrite } = await import("../server/terminal.mjs");
  for (const mode of ["output", "exit", "keystroke"]) {
    const writes = [];
    let data, exit;
    const flush = firstTerminalWrite({
      onData(fn) { data = fn; return { dispose() { data = null; } }; },
      onExit(fn) { exit = fn; return { dispose() { exit = null; } }; },
      write(value) { writes.push(value); },
    }, "echo ready\r");
    data("\x1b[2J\x1b[H");
    assert.deepEqual(writes, []);
    if (mode === "exit") exit();
    else if (mode === "output") data("PS > ");
    else flush();
    flush();
    assert.deepEqual(writes, mode === "exit" ? [] : ["echo ready\r"]);
    assert.equal(data, null);
    assert.equal(exit, null);
  }
});
