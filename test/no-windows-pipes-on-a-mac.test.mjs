import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createAgentAsks } from "../server/agent-sessions/agent-asks.mjs";
import { createTeamBridge } from "../server/agent-sessions/team-bridge.mjs";

// Bug bash #9. A Windows pipe name is not a path on a Mac: `server.listen()`
// takes it literally and leaves a Unix socket called `\\.\pipe\reach-...` in
// whatever folder the process was started from. 339 of them (113 each of the
// agent hook, the team bridge and the browser tools) had piled up in this
// repo. Reach itself picks its endpoint by platform, so it never does this;
// the Windows-parity tests, which pretend to be Windows on a Mac, did. Their
// shim now keeps that pretence out of the repo.
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const PIPES = "\\\\.\\pipe\\";
const windows = process.platform === "win32";
const mac = { skip: windows ? "a Mac or Linux only: Windows pipes are paths there" : false };
const run = (args, options) =>
  new Promise((resolve) => execFile(process.execPath, args, { timeout: 30000, ...options }, (error, stdout, stderr) =>
    resolve({ error, stdout: String(stdout), stderr: String(stderr) })));

const folder = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reach-no-pipes-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("the agent hook listens on a socket file, never a pipe name", mac, async (t) => {
  const dir = folder(t);
  const socketPath = path.join(dir, "asks.sock");
  const asks = createAgentAsks({ socketPath, dataDir: dir, waiting: async () => true, asking: async () => true });
  await asks.listen();
  t.after(() => asks.close?.());
  assert.equal(asks.socketPath, socketPath);
  assert.ok(!asks.socketPath.startsWith(PIPES));
  assert.ok(fs.statSync(socketPath).isSocket());
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith(PIPES)), []);
});

test("the team bridge listens on a socket file, never a pipe name", mac, async (t) => {
  const dir = folder(t);
  const socketPath = path.join(dir, "team.sock");
  const bridge = createTeamBridge({ socketPath, call: async () => ({}) });
  assert.equal(await bridge.listen(), true);
  t.after(() => bridge.close());
  assert.ok(fs.statSync(socketPath).isSocket());
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith(PIPES)), []);
});

// Pretending to be Windows is what made the litter, so this runs the pretence
// the way those tests do: a child with the shim, started in the repo, both
// listening on a pipe name and reaching itself through it.
test("a child pretending to be Windows leaves no pipe in Reach's folder, and still meets itself", mac, async (t) => {
  const shim = pathToFileURL(path.join(repo, "test/helpers/as-windows.mjs")).href;
  const pipe = `${PIPES}reach-test-${Date.now().toString(36)}`;
  const script = `
    import net from "node:net";
    const pipe = ${JSON.stringify(pipe)};
    const server = net.createServer((socket) => socket.end("met"));
    await new Promise((resolve, reject) => (server.once("error", reject), server.listen(pipe, resolve)));
    const answer = await new Promise((resolve, reject) => {
      const socket = net.connect(pipe);
      let text = "";
      socket.on("data", (chunk) => (text += chunk));
      socket.on("end", () => resolve(text));
      socket.on("error", reject);
    });
    console.log(JSON.stringify({ answer, platform: process.platform, address: server.address() }));
    server.close();
  `;
  const { error, stdout, stderr } = await run(["--import", shim, "--input-type=module", "-e", script], { cwd: repo });
  assert.equal(error, null, stderr);
  const result = JSON.parse(stdout.trim().split("\n").at(-1));
  assert.equal(result.platform, "win32", "the child took Windows' paths");
  assert.equal(result.answer, "met", "and still reached itself through the pipe name");
  // Nothing in the repo: the socket lives in the temp folder instead.
  assert.deepEqual(fs.readdirSync(repo).filter((name) => name.startsWith(PIPES)), [],
    "a Windows pipe name was left lying in Reach's folder");
  assert.ok(result.address.startsWith(os.tmpdir()) || result.address.includes("reach-as-windows-pipes"), result.address);
  fs.rmSync(result.address, { force: true });
});
