// Antigravity's chat showed only the words: the tool work it did between
// replies (740 of 974 entries in a real chat) was dropped, and every thought
// was printed in full, so the chat read as a wall of grey. Its tool calls now
// become items like the other agents', each step's output with the call that
// made it, and a thought is one line you tap open (Thought, AgentSession.tsx).
import assert from "node:assert/strict";
import test from "node:test";
import { parseAntigravityTranscript } from "../server/agent-sessions/antigravity.mjs";

// Antigravity writes each argument as JSON inside a JSON string.
const q = (value) => JSON.stringify(value);
const line = (entry) => JSON.stringify(entry);

const transcript = [
  line({
    type: "USER_INPUT",
    source: "USER_EXPLICIT",
    status: "DONE",
    step_index: 0,
    created_at: "2026-11-25T10:33:28Z",
    content: "<USER_REQUEST>\nRedesign the search view\n</USER_REQUEST>",
  }),
  line({
    type: "PLANNER_RESPONSE",
    source: "MODEL",
    step_index: 1,
    created_at: "2026-11-25T10:33:34Z",
    model: "gemini-4-neon-high",
    thinking: "I should look at the workspace first.",
    tool_calls: [{ name: "run_command", args: { CommandLine: q("ls -la"), toolSummary: q("List the workspace") } }],
  }),
  line({
    type: "GENERIC",
    source: "MODEL",
    status: "DONE",
    step_index: 2,
    created_at: "2026-11-25T10:33:35Z",
    truncated_fields: ["content"],
    content: "Command exited with code 0.\n\nCommand output:\ntotal 8\n",
  }),
  line({
    type: "PLANNER_RESPONSE",
    source: "MODEL",
    step_index: 3,
    created_at: "2026-11-25T10:33:40Z",
    tool_calls: [
      { name: "read_file", args: { Path: q("/Users/x/app/web/page.tsx"), StartLine: "1", EndLine: "300" } },
      { name: "edit_file", args: { Path: q("/Users/x/app/web/globals.css"), Target: q("color: red"), Replacement: q("color: blue") } },
    ],
  }),
  line({
    type: "GENERIC",
    source: "MODEL",
    status: "DONE",
    step_index: 4,
    created_at: "2026-11-25T10:33:42Z",
    content: "Both tools ran.",
  }),
  // Internal nagging Antigravity sends itself: never the person's chat.
  line({
    type: "SYSTEM_MESSAGE",
    source: "SYSTEM",
    status: "DONE",
    step_index: 5,
    created_at: "2026-11-25T10:33:43Z",
    content: "Reminder: work efficiently.",
  }),
  line({
    type: "CHECKPOINT",
    source: "SYSTEM",
    status: "DONE",
    step_index: 6,
    created_at: "2026-11-25T10:33:44Z",
    content: "# Resuming from a compaction\n\nUser requests so far…",
  }),
  line({
    type: "PLANNER_RESPONSE",
    source: "MODEL",
    step_index: 7,
    created_at: "2026-11-25T10:33:50Z",
    model: "gemini-4-neon-high",
    content: "The search view is redesigned.",
  }),
].join("\n");

test("Antigravity's tool work is in the chat, each step's output with its own call", () => {
  const { items } = parseAntigravityTranscript(transcript);
  const kinds = items.map((i) => i.kind);
  // Old parser: user, thinking, text only.
  assert.ok(kinds.includes("command"), `no command item in ${kinds.join(",")}`);
  assert.ok(kinds.includes("file-change"), `no file-change item in ${kinds.join(",")}`);

  const command = items.find((i) => i.kind === "command");
  assert.equal(command.text, "ls -la", "the command is shown as typed, not as JSON");
  assert.match(command.detail, /Command exited with code 0/, "its own output is on it");
  assert.equal(command.outputTruncated, true, "Antigravity said it cut the output");
  assert.equal(command.role, "tool");

  const read = items.find((i) => i.text?.startsWith("Read "));
  assert.equal(read.text, "Read web/page.tsx (lines 1–300)");
  assert.equal(read.detail, undefined, "one of two calls never claims the step's whole output");

  const edit = items.find((i) => i.kind === "file-change");
  assert.equal(edit.text, "web/globals.css");
  assert.equal(edit.detail, "- color: red\n+ color: blue");

  // Two calls in one step: Antigravity writes one combined output, so it gets
  // a line of its own rather than being attached to either call.
  const output = items.find((i) => i.text === "Output of 2 tools");
  assert.equal(output.detail, "Both tools ran.");

  assert.equal(items.filter((i) => i.kind === "notice").length, 1, "the compaction is said once");
  assert.equal(items.find((i) => i.kind === "notice").text, "Earlier messages were summarized");
  assert.ok(!items.some((i) => /work efficiently/.test(i.text || "")), "its own reminders stay out");

  assert.deepEqual(
    items.map((i) => i.id).filter((id, n, all) => all.indexOf(id) !== n),
    [],
    "every item has its own id",
  );
});

test("a tool Reach has no words for still says what it was", async () => {
  const { antigravityToolItem } = await import("../server/agent-sessions/antigravity.mjs");
  const named = antigravityToolItem({ name: "browse_page", args: { toolSummary: JSON.stringify("Open the docs") } }, "x", 0);
  assert.equal(named.text, "Open the docs");
  assert.equal(named.detail, undefined);
  const bare = antigravityToolItem({ name: "browse_page", args: { url: "https://example.com" } }, "x", 0);
  assert.equal(bare.text, "browse_page");
  assert.equal(bare.detail, JSON.stringify({ url: "https://example.com" }));
});

// Its plan and its questions carry the whole point of those lines: a plan
// read as "Updated the plan" and a question as "Asked a question" said
// nothing, while the chat's own transcript held every step and option.
test("the plan and the questions are shown, not just named", async () => {
  const { antigravityToolItem } = await import("../server/agent-sessions/antigravity.mjs");
  const plan = antigravityToolItem(
    {
      name: "update_steps",
      args: {
        steps: JSON.stringify([
          { status: "done", title: "Read the search view" },
          { status: "in_progress", title: "Rewrite its filters" },
          { status: "pending", title: "Check it on a phone" },
        ]),
      },
    },
    "p",
    0,
  );
  assert.equal(plan.text, "Rewrite its filters", "the step it is on is the line");
  assert.equal(plan.detail, "- [x] Read the search view\n- [ ] Rewrite its filters — now\n- [ ] Check it on a phone");

  const asked = antigravityToolItem(
    {
      name: "ask_question",
      args: {
        questions: JSON.stringify([
          { question: "Which list should it keep?", options: ["The folders", "Every chat"] },
        ]),
      },
    },
    "q",
    0,
  );
  assert.equal(asked.text, "Which list should it keep?");
  assert.equal(asked.detail, "**Which list should it keep?**\n- The folders\n- Every chat");

  // Several at once: how many, with each one's own options under it.
  const many = antigravityToolItem(
    { name: "ask_question", args: { questions: JSON.stringify([{ question: "One?", options: ["a"] }, { question: "Two?", options: [] }]) } },
    "r",
    0,
  );
  assert.equal(many.text, "Asked 2 questions");
  assert.equal(many.detail, "**One?**\n- a\n\n**Two?**");

  // A plan Antigravity wrote some other way is still a line, never a crash.
  const broken = antigravityToolItem({ name: "update_steps", args: { steps: "not json" } }, "s", 0);
  assert.equal(broken.text, "Updated the plan");
  assert.equal(broken.detail, "");
});
