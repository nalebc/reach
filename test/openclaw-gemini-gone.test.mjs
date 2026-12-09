// OpenClaw and Gemini CLI are gone from Reach (Dec 7): Gemini CLI was
// read-only here since Google moved personal accounts to Antigravity, and
// nothing was left that used OpenClaw. Detection, the lists an agent can be
// picked from, installs, relays, workflows and auto-continue must not name
// them again, and anything a phone or an older Reach saved for them must fail
// in words rather than open a chat that can't work.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { KNOWN_AGENTS } from "../server/agent-sessions/index.mjs";
import { AGENT_INSTALLS, installPlan } from "../server/agent-install.mjs";
import { RELAY_AGENTS, checkSteps, createRelays } from "../server/agent-sessions/relays.mjs";
import { WORKFLOW_AGENTS, checkTasks, plannerMessage } from "../server/agent-sessions/workflows.mjs";
import { CONTINUE_PRIORITY, canContinue, checkContinuePriority } from "../server/agent-sessions/auto-continue.mjs";
import { OLDEST_WORKING } from "../server/agent-sessions/compatibility.mjs";
import { sourceIcon, sourceName } from "../server/notification-items.mjs";
import { agentName } from "../server/agent-sessions/move.mjs";

const GONE = ["openclaw", "gemini"];
const ID = "0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee";

test("neither app is detected, installable or offered for new work", async () => {
  for (const gone of GONE) {
    assert.ok(!KNOWN_AGENTS.some((a) => a.agent === gone), `${gone} is still discovered`);
    assert.ok(!Object.hasOwn(AGENT_INSTALLS, gone), `${gone} still has an install recipe`);
    assert.ok(!RELAY_AGENTS.includes(gone), `${gone} can still take a relay step`);
    assert.ok(!WORKFLOW_AGENTS.includes(gone), `${gone} can still take a workflow task`);
    assert.ok(!CONTINUE_PRIORITY.includes(gone), `${gone} is still in the continue order`);
    assert.equal(canContinue(gone), false);
    assert.ok(!Object.hasOwn(OLDEST_WORKING, gone), `${gone} still has a version floor`);
    await assert.rejects(
      () => installPlan(gone, { platform: "darwin", has: async () => true }),
      /can't install that app/,
      `${gone} can still be installed`,
    );
    await assert.rejects(
      () => installPlan(gone, { platform: "win32", has: async () => true }),
      /can't install that app/,
      `${gone} can still be installed on Windows`,
    );
  }
  // What stayed: the two Reach drives, and Git for Windows that Claude needs.
  assert.deepEqual(Object.keys(AGENT_INSTALLS).sort(), ["claude", "codex"]);
});

test("a relay or workflow asked for one of them is refused, in words", () => {
  const from = { agent: "codex", id: ID };
  assert.throws(() => checkSteps([{ kind: "build", agent: "openclaw" }], from), /Choose Codex or Claude Code/);
  assert.throws(() => checkSteps([{ kind: "send", to: { agent: "openclaw", id: "agent:main:reach-x" } }], from), /Pick a Codex or Claude Code chat/);
  // "post" was OpenClaw's own last step: never a step a phone can ask for.
  assert.throws(() => checkSteps([{ kind: "post", to: { agent: "codex", id: ID } }], from), /Unknown step/);
  for (const gone of GONE)
    assert.throws(() => checkTasks([{ agent: gone, kind: "build", task: "x" }]), /choose Codex or Claude Code/);
  assert.throws(() => checkContinuePriority(["codex", "openclaw"]), /Choose this chat, or providers/);
  const plan = plannerMessage({ text: "Ship it" });
  for (const gone of GONE) assert.ok(!plan.toLowerCase().includes(gone), `the planner still mentions ${gone}`);
});

test("a chat one of them left behind can't start a relay", async () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "reach-gone-"));
  const relays = createRelays({
    sessions: { read: async () => ({ session: { title: "" }, items: [] }), list: () => ({ sessions: [] }) },
    file: path.join(dir, "relays.json"),
    setEvery: () => 0,
    clearEvery: () => {},
  });
  try {
    await assert.rejects(
      () => relays.start({ owner: "phone", from: { agent: "openclaw", id: "agent:main:whatsapp:family" }, steps: [{ kind: "build", agent: "claude" }], now: true }),
      /Unknown chat/,
    );
    await assert.rejects(
      () => relays.start({ owner: "phone", from: { agent: "gemini", id: ID }, steps: [{ kind: "build", agent: "claude" }], now: true }),
      /Unknown chat/,
    );
  } finally {
    relays.close?.();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a notification or history item saved for one of them still reads as something", () => {
  for (const gone of GONE) {
    // Not their old names, and not a crash either: a plain word.
    assert.equal(sourceName(gone), "Agent");
    assert.equal(sourceIcon(gone), "agent");
    assert.equal(agentName(gone), gone);
  }
});
