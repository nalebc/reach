import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { sourceName, agentName } from "../server/notification-items.mjs";

// Oct 6 audit: each agent should read as itself inside Reach's unified look.
const src = (name) => fs.readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");

test("a chat Reach only reads never says it waits in the Claude app, and its errors aren't Claude's card", () => {
  const session = src("AgentSession.tsx");
  assert.match(session, /: agent === "claude" && info\.live\?\.where !== "terminal"\s*\? "Claude app"\s*: "terminal"/);
  assert.match(session, /if \(agent !== "claude"\)\s*return \(\s*<div className="as-error codex">/);
});

test("every surface names the agents the same way", () => {
  assert.equal(sourceName("claude"), "Claude Code");
  assert.equal(agentName("claude"), "Claude Code");
  assert.match(src("Notifications.tsx"), /codex: "Codex",\s*claude: "Claude Code",/);
  // Home shows the computer, not chats (Oct 25: its agent list went with the
  // Tools rework); it keeps no names of its own that could drift.
  assert.doesNotMatch(src("HomeLive.tsx"), /claude: "Claude Code"|codex: "Codex"/);
  assert.match(src("ChatList.tsx"), /\{ agent: "claude", name: "Claude Code", supported: true \}/);
});

