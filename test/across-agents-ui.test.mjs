import test, { before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { startDom, settle, typeInto } from "./dom/harness.mjs";

// Working across agents (docs/ACROSS_AGENTS.md), through the real
// components: continuing in another agent when one runs out of usage, a
// second opinion, hand-offs, mentioning a chat and the All page. The computer
// is a stand-in that records what the phone sent.

const peer = { id: "mac", name: "Mac", url: "https://reach.test", token: "test-token", platform: "darwin" };
const CODEX = "0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee";
const CLAUDE = "11111111-2222-4333-8444-555555555555";
const NEW = "0199ffff-bbbb-7ccc-8ddd-eeeeeeeeeeee";
const LOGO = "data:image/png;base64,iVBORw0KGgo=";

const codexSession = (extra = {}) => ({
  agent: "codex",
  id: CODEX,
  title: "Fix login",
  cwd: "/work/app",
  branch: "main",
  origin: "app",
  inApp: true,
  updatedAt: Date.now(),
  createdAt: Date.now(),
  status: "idle",
  preview: "",
  archived: false,
  model: "gpt-6-astra",
  effort: "medium",
  mode: "guardian-approvals",
  held: null,
  ...extra,
});
const claudeSession = (extra = {}) => ({
  ...codexSession(),
  agent: "claude",
  id: CLAUDE,
  title: "Refactor auth",
  model: "claude-opus-5-5",
  effort: "max",
  mode: "auto",
  ...extra,
});
const idleLive = () => ({ version: 1, status: "idle", error: null, prompts: [], streaming: "", activity: null, items: 0 });
const both = (codex = {}, claude = {}) => [
  { agent: "codex", installed: true, signedIn: true, usable: true, ...codex },
  { agent: "claude", installed: true, signedIn: true, usable: true, ...claude },
];

const mac = {
  sent: [],
  pages: {},
  live: idleLive(),
  answers: {},
  reset() {
    this.sent = [];
    this.answers = {};
    this.pages = {
      [`codex:${CODEX}`]: { session: codexSession(), items: [] },
      [`claude:${CLAUDE}`]: { session: claudeSession(), items: [] },
      [`claude:${NEW}`]: { session: claudeSession({ id: NEW, title: "Fix login" }), items: [] },
      [`codex:${NEW}`]: { session: codexSession({ id: NEW, title: "Plan the API" }), items: [] },
    };
    this.live = idleLive();
  },
};
// What the phone sent: the route, and its body.
const record = (route) => (init) => {
  mac.sent.push({ route, body: init?.body ? JSON.parse(init.body) : null });
  return mac.answers[route] ?? { ok: true };
};
const routes = {
  "/api/sessions/models": () => ({ models: [], modes: [], mode: null }),
  "/api/sessions/health": () => ({ agents: [] }),
  "/api/sessions/logos": () => ({ version: "v1", logos: { codex: LOGO, claude: LOGO } }),
  "/api/sessions/commands": () => ({ commands: [] }),
  "/api/sessions": () => ({ sessions: [], errors: {} }),
};
for (const agent of ["codex", "claude"])
  for (const id of [CODEX, CLAUDE, NEW]) {
    routes[`/api/sessions/${agent}/${id}`] = () => mac.pages[`${agent}:${id}`] || { session: codexSession({ agent, id }), items: [] };
    routes[`/api/sessions/${agent}/${id}/live`] = async () => (await settle(60), mac.live);
    for (const action of ["messages", "move", "mode"])
      routes[`/api/sessions/${agent}/${id}/${action}`] = record(`/api/sessions/${agent}/${id}/${action}`);
  }

let dom, React, AgentSessionView, EverythingChat;
before(async () => {
  dom = await startDom({ mobile: true, routes });
  React = dom.React;
  ({ default: AgentSessionView } = await dom.load("/src/AgentSession.tsx"));
  ({ default: EverythingChat } = await dom.load("/src/EverythingChat.tsx"));
});
after(() => dom?.close());
beforeEach(() => {
  // An earlier full-App case must not leave a page beneath this standalone view.
  dom.window.history.replaceState(null, "");
  dom.errors.length = 0;
  mac.reset();
  dom.window.localStorage.clear();
  dom.window.sessionStorage.clear();
});
const views = [];
afterEach(async () => {
  for (const view of views.splice(0)) await view.unmount();
});
const mount = async (element) => {
  const view = await dom.render(element);
  views.push(view);
  return view;
};
const $ = (selector) => dom.document.querySelector(selector);
const $$ = (selector) => [...dom.document.querySelectorAll(selector)];
const button = (label) =>
  $$("button").find((b) => b.getAttribute("aria-label") === label || b.textContent.trim() === label);
const click = async (element) => {
  assert.ok(element, "button exists");
  element.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  await settle();
};
// If usage runs out: its two choices, by their titles.
const choice = (title) => $$(".continue-choice").find((b) => b.querySelector("strong")?.textContent === title);
const open = async (session, health, extra = {}) =>
  mount(
    React.createElement(AgentSessionView, {
      peer,
      session,
      siblings: [],
      health,
      logos: { codex: LOGO, claude: LOGO },
      onSelect() {},
      onBack() {},
      ...extra,
    }),
  );
const limitError = (at = Date.now()) => ({
  id: "t2:error",
  role: "system",
  kind: "error",
  text: "You’ve hit your usage limit.",
  detail: "usageLimitExceeded",
  turnId: "t2",
  at,
});

test("out of Codex usage, the chat continues in Claude Code in two taps and keeps working", async () => {
  mac.pages[`codex:${CODEX}`].items = [
    { id: "u1", role: "user", kind: "text", text: "Fix the login bug", turnId: "t2" },
    limitError(),
  ];
  mac.answers[`/api/sessions/codex/${CODEX}/move`] = { agent: "claude", id: NEW, resumed: true };
  const opened = [];
  await open(codexSession(), both({ usable: false, resetsAt: Date.UTC(2026, 9, 16, 21, 25) }), { onSelect: (s) => opened.push(s) });
  const offer = await dom.waitFor(() => $(".usage-continue-offer"));
  assert.equal(offer.getAttribute("aria-label"), "Continue in Claude Code");
  // The first tap says what happens; nothing is sent yet.
  await click(offer);
  assert.match($(".usage-continue-text").textContent, /Claude Code picks up where Codex stopped and keeps working/);
  assert.deepEqual(mac.sent, []);
  await click(button("Continue"));
  await dom.waitFor(() => opened.length === 1);
  assert.deepEqual(mac.sent, [{ route: `/api/sessions/codex/${CODEX}/move`, body: { to: "claude", resume: true } }]);
  assert.deepEqual([opened[0].agent, opened[0].id], ["claude", NEW]);
  assert.deepEqual(opened[0].movedFrom, { agent: "codex", id: CODEX, title: "Fix login" });
  assert.deepEqual(dom.errors, []);
});

test("an agent that is also out of usage isn't offered, and an old limit with usage back offers nothing", async () => {
  mac.pages[`codex:${CODEX}`].items = [limitError()];
  await open(codexSession(), both({ usable: false }, { usable: false }));
  await dom.waitFor(() => $(".usage-strip"));
  assert.deepEqual($$(".usage-continue-offer").map((b) => b.getAttribute("aria-label")), ["Auto-continue, off. Opens settings"], "Claude Code is out too");
  await views.splice(0)[0].unmount();
  // A day-old limit, Codex usable again: no strip at all.
  mac.pages[`codex:${CODEX}`].items = [limitError(Date.now() - 86400000)];
  await open(codexSession(), both());
  await dom.waitFor(() => $(".as-error.codex"));
  assert.equal($(".usage-strip"), null);
  assert.deepEqual(dom.errors, []);
});

test("out of usage, the line opens Auto-continue: continue here first, or the provider order", async () => {
  mac.pages[`codex:${CODEX}`].items = [limitError()];
  await open(codexSession(), both({ usable: false }));
  await click(await dom.waitFor(() => $(".usage-auto-continue")));
  await dom.waitFor(() => choice("Continue here"));
  assert.equal(choice("Continue here").getAttribute("aria-checked"), "true");
  assert.match(choice("Continue here").textContent, /When Codex is back/);
  assert.equal($(".continue-priority"), null, "the order shows only for switching");
  await click(choice("Switch provider"));
  await dom.waitFor(() => $(".continue-priority"));
  assert.deepEqual($$(".continue-priority strong").map((n) => n.textContent), ["Codex", "Claude Code"]);
  assert.deepEqual(mac.sent, []);
  assert.deepEqual(dom.errors, []);
});

// Oct 14: "what if i want to continue in same chat when back".
test("Continue here turns auto-continue on for this chat alone, and says so", async t => {
  routes["/api/sessions/relays"] = record("/api/sessions/relays");
  t.after(() => delete routes["/api/sessions/relays"]);
  mac.answers["/api/sessions/relays"] = { relay: relayOf({ trigger: "usage", priority: ["codex"], steps: [] }) };
  dom.window.localStorage.setItem("reach-continue-priority:mac", JSON.stringify(["claude", "codex"]));
  dom.window.localStorage.setItem("reach-continue-mode:mac", "here");
  await open(codexSession(), both());
  await click(await dom.waitFor(() => button("More")));
  await click(button("Automation"));
  await click($$(".relay-menu-item").find(b => b.textContent.includes("If usage runs out")));
  await dom.waitFor(() => choice("Continue here"));
  assert.equal(choice("Continue here").getAttribute("aria-checked"), "true");
  await click(button("Turn on"));
  await dom.waitFor(() => $(".as-auto-on"));
  assert.deepEqual(mac.sent[0], { route: "/api/sessions/relays", body: { from: { agent: "codex", id: CODEX }, priority: ["codex"], trigger: "usage" } });
  // The order to switch in stays as it was for next time.
  assert.deepEqual(JSON.parse(dom.window.localStorage.getItem("reach-continue-priority:mac")), ["claude", "codex"]);
  assert.equal(dom.window.localStorage.getItem("reach-continue-mode:mac"), "here");
  assert.deepEqual(dom.errors, []);
});

test("continuing here, out of usage, the enabled button replaces the waiting row", async () => {
  await open(codexSession(), both(), { relays: [relayOf({ trigger: "usage", priority: ["codex"], steps: [], holding: true })] });
  const auto = await dom.waitFor(() => $(".usage-auto-continue.on"));
  assert.equal(auto.getAttribute("aria-pressed"), "true");
  assert.equal(auto.getAttribute("aria-label"), "Auto-continue, on. Opens settings");
  assert.equal($(".relay-row"), null);
  await click(auto);
  await dom.waitFor(() => $(".continue-on"));
  assert.equal(choice("Continue here").getAttribute("aria-checked"), "true");
  assert.deepEqual(dom.errors, []);
});

test("a move whose continue message couldn't go opens the new chat with it in the box", async () => {
  mac.pages[`codex:${CODEX}`].items = [limitError()];
  mac.answers[`/api/sessions/codex/${CODEX}/move`] = { agent: "claude", id: NEW, resumed: false, resumeError: "Claude Code is signed out." };
  const opened = [];
  await open(codexSession(), both({ usable: false }), { onSelect: (s) => opened.push(s) });
  await click(await dom.waitFor(() => $(".usage-continue-offer")));
  await click(button("Continue"));
  await dom.waitFor(() => opened.length === 1);
  assert.equal(dom.window.sessionStorage.getItem(`reach-chat-draft:mac:claude:${NEW}`), "Continue where you left off.");
  assert.deepEqual(dom.errors, []);
});

for (const platform of ["darwin", "win32"]) {
  for (const agent of ["claude", "codex"]) {
    test(`already continued work opens the existing chat instead of offering another move (${agent}, ${platform}, mocked host)`, async () => {
      const to = agent === "claude" ? "codex" : "claude";
      const source = agent === "claude" ? claudeSession : codexSession;
      const at = Date.now();
      const session = source({ movedTo: [{ agent: to, id: NEW, at }] });
      mac.pages[`${agent}:${session.id}`] = { session, items: [limitError(at - 1000)] };
      const opened = [];
      await open(session, both(agent === "codex" ? { usable: false } : {}, agent === "claude" ? { usable: false } : {}), {
        peer: { ...peer, platform }, onSelect: (s) => opened.push(s),
      });
      const existing = await dom.waitFor(() => $(".usage-open-continuation"));
      assert.equal($$(".as-error").length, 0, "the active native limit is merged into the recovery card");
      assert.ok($(".usage-strip").contains(existing), "the existing continuation opens from that same card");
      assert.equal(existing.getAttribute("aria-label"), `Open in ${to === "codex" ? "Codex" : "Claude Code"}`);
      assert.equal($(".usage-auto-continue"), null);
      assert.equal($$(".usage-continue-offer").length, 1);
      await click(existing);
      assert.deepEqual(opened.map(s => [s.agent, s.id]), [[to, NEW]]);
      assert.deepEqual(mac.sent, [], "opening existing work never starts another move");
      assert.deepEqual(dom.errors, []);
    });
  }
}

for (const fork of [false, true]) {
  test(`${fork ? "a fork" : "an earlier continuation followed by new work"} keeps the current chat's continue controls`, async () => {
    const at = Date.now();
    const session = claudeSession({ movedTo: [{ agent: "codex", id: NEW, at: at - 2000, fork }] });
    mac.pages[`claude:${CLAUDE}`] = { session, items: [
      { id: "u1", role: "user", kind: "text", text: "Continue the work here", at: fork ? at - 3000 : at - 1000 },
      limitError(fork ? at - 2500 : at - 500),
    ] };
    await open(session, both({}, { usable: false }));
    await dom.waitFor(() => $(".usage-auto-continue"));
    assert.equal($(".usage-open-continuation"), null);
    assert.match($(".usage-continue-offer").getAttribute("aria-label"), /Continue in Codex/);
    assert.deepEqual(dom.errors, []);
  });
}


const relayOf = (extra = {}) => ({
  id: "r1",
  state: "waiting",
  problem: "",
  createdAt: Date.now(),
  updatedAt: Date.now(),
  next: 0,
  steps: [{ kind: "build", agent: "claude" }],
  chain: [{ agent: "codex", id: CODEX, title: "Fix login" }],
  sent: [],
  ...extra,
});
const turn = () => [
  { id: "u1", role: "user", kind: "text", text: "Fix the login bug" },
  { id: "a1", role: "assistant", kind: "text", text: "Fixed: the token was compared as a number." },
];

const routeLabels = (sheet) => [...sheet.querySelectorAll(".relay-route .relay-node:not(.add)")].map((n) => n.querySelector(".relay-node-label").textContent);

test("a second opinion from a reply starts a review in the other agent, sent back here when done", async (t) => {
  mac.pages[`codex:${CODEX}`].items = turn();
  routes["/api/sessions/relays"] = record("/api/sessions/relays");
  t.after(() => delete routes["/api/sessions/relays"]);
  mac.answers["/api/sessions/relays"] = {
    relay: relayOf({ next: 1, steps: [{ kind: "review", agent: "claude" }, { kind: "back" }], chain: [{ agent: "codex", id: CODEX, title: "Fix login" }, { agent: "claude", id: NEW, title: "Review: Fix login" }] }),
    opened: { agent: "claude", id: NEW },
  };
  const opened = [];
  await open(codexSession(), both(), { onSelect: (s) => opened.push(s) });
  await click(await dom.waitFor(() => $(".relay-opinion")));
  const sheet = await dom.waitFor(() => $(".relay-sheet"));
  assert.ok(sheet.classList.contains("reach-native"), "Reach's own look, not either app's");
  // The route: Codex replied, Claude Code reviews, Codex gets it back.
  assert.deepEqual(routeLabels(sheet), ["replied", "reviews", "gets it back"]);
  assert.match(sheet.querySelector(".relay-say").textContent, /Claude Code checks Codex’s reply and changed files for mistakes.*asks before making changes/);
  // The reviewer's tile switches reviewer; back to Claude Code.
  await click(sheet.querySelector('.relay-node[aria-label="Claude Code reviews"]'));
  assert.equal(sheet.querySelector(".relay-go").textContent, "Ask a new Codex chat");
  await click(sheet.querySelector('.relay-node[aria-label="Codex reviews"]'));
  assert.equal(sheet.querySelector(".relay-go").textContent, "Ask Claude Code");
  assert.equal(sheet.querySelector(".relay-switch input").checked, true, "sent back by default");
  await click(sheet.querySelector(".relay-go"));
  await dom.waitFor(() => !$(".relay-sheet"));
  assert.deepEqual(mac.sent, [
    { route: "/api/sessions/relays", body: { from: { agent: "codex", id: CODEX }, steps: [{ kind: "review", agent: "claude" }, { kind: "back" }], now: true, item: "a1" } },
  ]);
  // Here, it says where the review is, with the way there; nothing opened by itself.
  const row = await dom.waitFor(() => $(".relay-row"));
  assert.match(row.textContent, /Claude Code is on it in “Review: Fix login”\. Then the review goes back to Codex/);
  assert.equal(opened.length, 0);
  await click([...row.querySelectorAll("button")].find((b) => b.textContent === "Open"));
  assert.deepEqual([opened[0].agent, opened[0].id], ["claude", NEW]);
  assert.deepEqual(dom.errors, []);
});

test("while the agent works, a handoff has clear choices, optional follow-ups, and can be cancelled", async (t) => {
  mac.pages[`codex:${CODEX}`].items = [{ id: "u1", role: "user", kind: "text", text: "Plan the login" }];
  mac.live = { ...mac.live, status: "running" };
  routes["/api/sessions/relays"] = record("/api/sessions/relays");
  routes["/api/sessions/relays/r1/cancel"] = record("/api/sessions/relays/r1/cancel");
  t.after(() => {
    delete routes["/api/sessions/relays"];
    delete routes["/api/sessions/relays/r1/cancel"];
  });
  mac.answers["/api/sessions/relays"] = { relay: relayOf({ steps: [{ kind: "build", agent: "claude", instructions: "Add tests too" }, { kind: "review", agent: "codex" }, { kind: "back" }] }) };
  mac.answers["/api/sessions/relays/r1/cancel"] = { cancelled: true };
  mac.pages[`codex:${CODEX}`].session = codexSession({ status: "running" });
  await open(codexSession({ status: "running" }), both());
  await dom.waitFor(() => $(".as-working"));
  await click(button("When this finishes"));
  const sheet = await dom.waitFor(() => $(".relay-sheet"));
  assert.equal(sheet.querySelector("h2").textContent, "When this finishes");
  assert.equal(sheet.querySelector(".relay-when-line").textContent, "When Codex finishes");
  assert.equal($(".relay-when"), null, "only when it finishes: nothing to send yet");
  assert.equal(sheet.querySelector('select[aria-label="Agent for the new chat"]').value, "claude");
  assert.equal(sheet.querySelector('select[aria-label="What should it do?"]').value, "build");
  assert.equal(sheet.querySelector(".handoff-followups").open, false);
  await click(sheet.querySelector(".handoff-followups summary"));
  await click(button("Add a review of the finished work"));
  await click(button("Send the review back for fixes"));
  assert.equal(sheet.querySelectorAll(".handoff-followup").length, 2);
  assert.equal(sheet.querySelector(".handoff-add"), null, "three steps at most");
  assert.match(sheet.textContent, /Send the review back to Claude Code to address the findings/);
  await typeInto(sheet.querySelector(".relay-instructions"), "Add tests too");
  await click(button("Hand off when it finishes"));
  await dom.waitFor(() => !$(".relay-sheet"));
  assert.deepEqual(mac.sent[0], {
    route: "/api/sessions/relays",
    body: {
      from: { agent: "codex", id: CODEX },
      steps: [{ kind: "build", agent: "claude", instructions: "Add tests too" }, { kind: "review", agent: "codex" }, { kind: "back" }],
      now: false,
    },
  });
  const row = await dom.waitFor(() => $(".relay-row"));
  assert.match(row.textContent, /When Codex finishes: Claude Code builds it, then Codex reviews it, then the review goes back to Claude Code/);
  await click(button("Cancel handoff"));
  assert.equal(mac.sent[1].route, "/api/sessions/relays/r1/cancel");
  await dom.waitFor(() => !$(".relay-row"));
  assert.deepEqual(dom.errors, []);
});

// Oct 14: "We already have when finishes in the chat. No need to have it
// again in the menu."
test("while it works, When this finishes is the chip in the chat, not again in the menu", async () => {
  mac.pages[`codex:${CODEX}`].session = codexSession({ status: "running" });
  await open(codexSession({ status: "running" }), both());
  await dom.waitFor(() => $(".as-working"));
  assert.ok(button("When this finishes"), "the chip above the box");
  await click(button("More"));
  await click(button("Automation"));
  const rows = $$(".relay-menu-item").map(b => b.textContent.trim());
  assert.equal(rows.some(r => /When this finishes|Hand off work/.test(r)), false);
  assert.ok(rows.some(r => r.includes("If usage runs out")));
  assert.deepEqual(dom.errors, []);
});

test("an idle chat's reply can go now into a chat you pick", async (t) => {
  mac.pages[`codex:${CODEX}`].items = turn();
  routes["/api/sessions/relays"] = record("/api/sessions/relays");
  t.after(() => delete routes["/api/sessions/relays"]);
  mac.answers["/api/sessions/relays"] = { relay: relayOf({ state: "done", next: 1, steps: [{ kind: "send", to: { agent: "claude", id: CLAUDE, title: "Refactor auth" } }] }), opened: { agent: "claude", id: CLAUDE } };
  await open(codexSession(), both(), { everyone: [codexSession(), claudeSession(), claudeSession({ id: NEW, title: "Old", archived: true })] });
  assert.equal(button("When this finishes"), undefined, "idle: no chip above the box");
  assert.equal(button("Hand off this reply"), undefined);
  await click(button("More"));
  await click(button("Automation"));
  await click(button("Hand off work…"));
  const sheet = await dom.waitFor(() => $(".relay-sheet"));
  assert.equal(sheet.querySelector('.relay-when [aria-checked="true"]').textContent, "Now — latest reply");
  const destination = sheet.querySelector('select[aria-label="Where should the work go?"]');
  destination.value = "existing";
  destination.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  await settle();
  assert.match(sheet.querySelector(".handoff-help").textContent, /sent as a new message/);
  assert.equal(sheet.querySelector(".handoff-followups"), null);
  assert.equal(button("Hand off now").disabled, true, "a chat first");
  const chats = [...sheet.querySelectorAll(".relay-chat")];
  assert.deepEqual(chats.map((c) => c.querySelector("span").textContent), ["Refactor auth"], "not this chat, not archived ones");
  await click(chats[0]);
  assert.equal(chats[0].getAttribute("aria-selected"), "true");
  await click(button("Hand off now"));
  await dom.waitFor(() => mac.sent.length === 1);
  assert.deepEqual(mac.sent[0].body, { from: { agent: "codex", id: CODEX }, steps: [{ kind: "send", to: { agent: "claude", id: CLAUDE } }], now: true });
  assert.deepEqual(dom.errors, []);
});

test("handoff review uses a new chat and clears follow-ups when switching destinations", async (t) => {
  mac.pages[`codex:${CODEX}`].items = turn();
  routes["/api/sessions/relays"] = record("/api/sessions/relays");
  t.after(() => delete routes["/api/sessions/relays"]);
  mac.answers["/api/sessions/relays"] = { relay: relayOf({ steps: [{ kind: "review", agent: "claude" }] }) };
  await open(codexSession(), both());
  assert.equal(button("Hand off this reply"), undefined);
  await click(button("More"));
  await click(button("Automation"));
  await click(button("Hand off work…"));
  const sheet = await dom.waitFor(() => $(".relay-sheet"));
  await click(sheet.querySelector(".handoff-followups summary"));
  await click(button("Add a review of the finished work"));
  const select = async (label, value) => {
    const el = sheet.querySelector(`select[aria-label="${label}"]`);
    el.value = value;
    el.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await settle();
  };
  await select("Where should the work go?", "existing");
  await select("Where should the work go?", "new");
  assert.equal(sheet.querySelectorAll(".handoff-followup").length, 0);
  await select("What should it do?", "review");
  assert.equal(sheet.querySelector(".relay-instructions"), null, "no instructions field that a review would ignore");
  assert.match(sheet.querySelector(".handoff-help").textContent, /Checks the reply/);
  await click(button("Hand off now"));
  await dom.waitFor(() => mac.sent.length === 1);
  assert.deepEqual(mac.sent[0].body, {
    from: { agent: "codex", id: CODEX }, steps: [{ kind: "review", agent: "claude" }], now: true,
  });
  assert.deepEqual(dom.errors, []);
});

test("@ offers chats from any agent; one picked goes along with the message, shown by its name", async () => {
  mac.pages[`codex:${CODEX}`].items = turn();
  await open(codexSession(), both(), {
    everyone: [codexSession(), claudeSession(), claudeSession({ id: NEW, title: "Plan the API", updatedAt: Date.now() - 1000 })],
  });
  const box = await dom.waitFor(() => $(".as-composer textarea"));
  await typeInto(box, "Like @ref");
  const option = await dom.waitFor(() => $(".as-mention-chat"));
  assert.equal($$(".as-mention-chat").length, 1, "only the chats whose name has the words, never this one");
  assert.match(option.textContent, /Refactor auth.*Claude Code · app/);
  await click(option);
  assert.equal(box.value, "Like ");
  assert.equal($(".as-mention-chip").textContent.trim(), "Refactor auth");
  await typeInto(box, "this, please.");
  await click(button("Send"));
  await dom.waitFor(() => mac.sent.length === 1);
  assert.deepEqual(mac.sent[0].body.chats, [{ agent: "claude", id: CLAUDE }]);
  assert.equal(mac.sent[0].body.text, "Like this, please.");
  assert.equal($(".as-mention-chip"), null, "sent: the box is clear");
  // The transcript holds the blocks Reach put ahead of it; the bubble shows the words.
  mac.pages[`codex:${CODEX}`].items = [
    ...turn(),
    { id: "u2", role: "user", kind: "text", text: '<reach-chat from="Claude Code" chat="Refactor auth">\n## Note\nQuoted.\n</reach-chat>\n\n## My request:\nLike this, please.' },
  ];
  mac.live = { ...mac.live, version: mac.live.version + 1, items: mac.live.items + 1 };
  await dom.waitFor(() => $$(".as-user").some((u) => /Like this, please/.test(u.textContent) && /Refactor auth/.test(u.textContent)));
  const bubble = $$(".as-user").find((u) => /Like this, please/.test(u.textContent));
  assert.doesNotMatch(bubble.textContent, /Quoted|reach-chat|My request/);
  assert.equal($$(".as-user.pending").length, 0, "the sent copy gave way to the transcript's");
  assert.deepEqual(dom.errors, []);
});

const home = (sessions, health = both(), extra = {}) =>
  mount(
    React.createElement(EverythingChat, {
      peer,
      feed: { sessions, errors: {}, health, failure: "", relays: [], reload: async () => {}, recheck: () => {}, ...extra },
    }),
  );

test("the All page groups every agent's chats by project, warns of files two chats changed, and searches them all", async (t) => {
  const now = Date.now();
  const sessions = [
    codexSession({ title: "Fix login", cwd: "/work/app", status: "running", updatedAt: now - 1000 }),
    claudeSession({ title: "Refactor auth", cwd: "/work/app/.claude/worktrees/bold-fox", updatedAt: now - 2000 }),
    claudeSession({ id: NEW, title: "Plan the API", cwd: "/work/api", status: "waiting", updatedAt: now - 60000 }),
  ];
  const journal = [];
  Object.assign(routes, {
    "/api/sessions/activity": () => ({
      chats: [
        { agent: "codex", id: CODEX, title: "Fix login", cwd: "/work/app", files: [{ file: "/work/app/src/auth.ts", at: now }, { file: "/work/app/src/login.ts", at: now }] },
      ],
      overlaps: [
        {
          file: "/work/app/src/auth.ts",
          chats: [
            { agent: "codex", id: CODEX, title: "Fix login", at: now },
            { agent: "claude", id: CLAUDE, title: "Refactor auth", at: now },
          ],
        },
      ],
    }),
    // The away report is gone: nothing asks for it.
    "/api/sessions/journal": () => (journal.push(1), { events: [], waiting: [], now }),
    "/api/sessions/search": (init, href) => ({
      partial: false,
      results:
        href.searchParams.get("q") === "token"
          ? [{ agent: "claude", id: CLAUDE, role: "assistant", at: now - 3000, snippet: "…the token was compared as a number…", title: "Refactor auth", cwd: "/work/app", listed: true }]
          : [],
    }),
  });
  t.after(() => {
    for (const r of ["/api/sessions/activity", "/api/sessions/journal", "/api/sessions/search"]) delete routes[r];
  });
  dom.window.localStorage.setItem("reach.chatAgent", "all");
  await home(sessions, both(), {
    relays: [
      {
        id: "r1",
        state: "waiting",
        problem: "",
        createdAt: now,
        updatedAt: now,
        next: 0,
        steps: [{ kind: "build", agent: "claude" }],
        chain: [{ agent: "codex", id: CODEX, title: "Fix login" }],
        sent: [],
      },
      // Auto-continue that only waits for a limit: a sign in its chat, not a handoff here.
      {
        id: "r2",
        trigger: "usage",
        priority: ["claude", "codex"],
        state: "waiting",
        problem: "",
        createdAt: now,
        updatedAt: now,
        next: 0,
        steps: [{ kind: "send", to: { agent: "codex", id: CLAUDE } }],
        chain: [{ agent: "claude", id: CLAUDE, title: "Refactor auth" }],
        sent: [],
      },
    ],
  });
  const hub = await dom.waitFor(() => $(".chat-hub"));
  assert.equal(hub.querySelector(".chat-current-name").textContent, "All");
  await click([...hub.querySelectorAll(".hub-view-switch button")].find((button) => button.textContent === "Projects"));
  // Projects across agents: the Claude worktree belongs to its project.
  const projects = await dom.waitFor(() => ($$(".hub-project").length === 2 ? $$(".hub-project") : null));
  assert.deepEqual(projects.map((p) => p.querySelector(".chat-project-name").textContent), ["app", "api"]);
  assert.deepEqual([...projects[0].querySelectorAll(".chat-card strong")].map((e) => e.textContent), ["Fix login", "Refactor auth"]);
  assert.match(projects[0].textContent, /Changed auth\.ts, login\.ts/);
  const warning = await dom.waitFor(() => $(".hub-overlap"));
  assert.equal(warning.closest("details").open, false, "shared edits are collapsed by default");
  assert.match(warning.textContent, /src\/auth\.ts changed by Codex \(“Fix login”\) and Claude Code \(“Refactor auth”\) in the last half hour/);
  // No "while you were away" card, and nothing asked for one.
  assert.equal($(".hub-away"), null);
  assert.deepEqual(journal, []);
  // Handoffs show in their own chat, not again above the list (Nov 28).
  assert.equal($(".hub-relays"), null);
  // One app filter (the picker at the top), and no key button outside API chats.
  assert.equal($('[aria-label="Switch chat view"]'), null);
  assert.equal($(".ac-hero-btn"), null);
  assert.equal(button("Chat list menu"), undefined);
  // One search: names at once, what was said from the Mac.
  await click($('.chat-hub .chat-mobile-tools [aria-label="Search chats"]'));
  await typeInto($('input[aria-label="Search all chats"]'), "token");
  const hit = await dom.waitFor(() => $$(".hub-hit").find((h) => /compared as a number/.test(h.textContent)));
  assert.match(hit.textContent, /Refactor auth.*Claude Code: …the token was compared as a number…/);
  await click(hit);
  await dom.waitFor(() => $(".as-page"));
  assert.match($(".as-title strong").textContent, /Refactor auth/);
  assert.deepEqual(dom.errors, []);
});

test("with one agent, there's no All page; a new chat from All starts in a real app", async () => {
  dom.window.localStorage.setItem("reach.chatAgent", "all");
  await home([codexSession()], [{ agent: "codex", installed: true, signedIn: true, usable: true }]);
  await dom.waitFor(() => $(".chat-library"));
  assert.equal($(".chat-hub"), null);
  assert.equal(dom.window.localStorage.getItem("reach.chatAgent"), "codex");
  await views.splice(0)[0].unmount();
  dom.window.localStorage.setItem("reach.chatAgent", "all");
  await home([codexSession(), claudeSession()]);
  await dom.waitFor(() => $(".chat-hub"));
  await click(button("New chat"));
  const sheet = await dom.waitFor(() => $(".chat-create-sheet"));
  assert.equal(sheet.querySelector("textarea").getAttribute("aria-label"), "New Codex chat");
  assert.ok(![...sheet.querySelectorAll("button")].some((b) => b.textContent.trim() === "All"), "All isn't an app to start in");
  assert.deepEqual(dom.errors, []);
});

test("from All, New chat starts in an agent that can answer, and one out of usage says so above its box and still starts", async () => {
  dom.window.localStorage.setItem("reach.chatAgent", "all");
  // Codex out of usage; Claude's usage unknown (never read as out).
  await home([codexSession(), claudeSession()], both({ usable: false, resetsAt: Date.now() + 3600000 }, { usable: null }));
  await click(await dom.waitFor(() => button("New chat")));
  const sheet = await dom.waitFor(() => $(".chat-create-sheet"));
  assert.equal(sheet.querySelector(".chat-app-switch-current").getAttribute("aria-label"), "Change app, Claude Code selected");
  assert.equal(sheet.querySelector("textarea").getAttribute("aria-label"), "New Claude Code chat");
  await typeInto(sheet.querySelector("textarea"), "Fix the header");
  assert.equal(button("Start").disabled, false);
  // Codex picked anyway: it says it's out, and what you send still starts
  // the chat, to continue once usage is back (Oct 10).
  await click(sheet.querySelector(".chat-app-switch-current"));
  assert.equal(sheet.querySelector('.chat-app-switch-menu [aria-label="Codex"] small').textContent, "Out of usage");
  await click(sheet.querySelector('.chat-app-switch-menu [aria-label="Codex"]'));
  const box = await dom.waitFor(() => sheet.querySelector('textarea[aria-label="New Codex chat"]'));
  assert.match(sheet.querySelector(".chat-status.out-of-usage span").textContent, /^Out of usage until /);
  await typeInto(box, "Fix the header");
  assert.equal(button("Start").disabled, false);
  assert.deepEqual(dom.errors, []);
});

// From All with no app picked, the app was worked out again on every
// render from the agents' health: one coming back mid-typing switched it.
test("from All, New chat stays on the agent it opened on while the agents' health changes", async () => {
  dom.window.localStorage.setItem("reach.chatAgent", "all");
  let setHealth;
  function Live() {
    const [health, set] = React.useState(both({ usable: false }, { usable: true }));
    setHealth = set;
    return React.createElement(EverythingChat, {
      peer,
      feed: { sessions: [codexSession(), claudeSession()], errors: {}, health, failure: "", relays: [], reload: async () => {}, recheck: () => {} },
    });
  }
  await mount(React.createElement(Live));
  await click(await dom.waitFor(() => button("New chat")));
  const sheet = await dom.waitFor(() => $(".chat-create-sheet"));
  assert.equal(sheet.querySelector("textarea").getAttribute("aria-label"), "New Claude Code chat");
  await typeInto(sheet.querySelector("textarea"), "Fix the header");
  // Codex's usage is back, Claude's runs out: the box stays Claude Code's.
  dom.update(() => setHealth(both({ usable: true }, { usable: false })));
  await settle(50);
  const box = sheet.querySelector("textarea");
  assert.equal(box.getAttribute("aria-label"), "New Claude Code chat");
  assert.equal(box.value, "Fix the header");
  assert.deepEqual(dom.errors, []);
});

const teamOf = (extra = {}) => ({
  id: "team-1",
  state: "active",
  lead: { agent: "codex", id: CODEX },
  helpers: ["claude"],
  cwd: "/work/app",
  title: "Ship pagination",
  createdAt: Date.now(),
  updatedAt: Date.now(),
  left: 10,
  tasks: [
    { id: "t1", helper: "claude", kind: "build", title: "Add pagination", chat: { agent: "claude", id: CLAUDE, title: "Team · Add pagination" }, state: "working", startedAt: Date.now(), updatedAt: Date.now() },
    { id: "t2", helper: "claude", kind: "review", title: "Check the tests", chat: { agent: "claude", id: NEW }, state: "done", startedAt: Date.now(), updatedAt: Date.now() },
  ],
  ...extra,
});

test("a new chat can be a team: the lead and its helpers drawn as a route, started in one tap", async (t) => {
  routes["/api/sessions/teams"] = record("/api/sessions/teams");
  t.after(() => delete routes["/api/sessions/teams"]);
  mac.answers["/api/sessions/teams"] = { team: teamOf({ tasks: [] }), threadId: NEW };
  await home([codexSession(), claudeSession()]);
  await click(await dom.waitFor(() => button("New chat")));
  const sheet = await dom.waitFor(() => $(".chat-create-sheet"));
  await click(button("Add"));
  await click($$('[role="menuitemcheckbox"]').find((b) => b.textContent.startsWith("Team")));
  const picker = sheet.querySelector(".team-picker");
  assert.ok(picker.classList.contains("reach-native"));
  assert.deepEqual(routeLabels(picker), ["leads", "helps"]);
  assert.equal(picker.querySelector(".team-say").textContent, "Codex leads. It hands work to Claude Code and checks what comes back.");
  // A second Codex can help too; a helper's tile takes it off again.
  await click(picker.querySelector('.relay-node.add[aria-label="Add Codex as a helper"]'));
  assert.deepEqual(routeLabels(picker), ["leads", "helps", "a second one"]);
  await click(picker.querySelector('.relay-node[aria-label="Codex a second one"]'));
  assert.deepEqual(routeLabels(picker), ["leads", "helps"]);
  await typeInto(sheet.querySelector("textarea"), "Ship pagination with tests");
  assert.equal(sheet.querySelector("textarea").getAttribute("aria-label"), "New team led by Codex");
  await click(button("Start team"));
  await dom.waitFor(() => mac.sent.length === 1);
  assert.equal(mac.sent[0].route, "/api/sessions/teams");
  assert.deepEqual(
    { lead: mac.sent[0].body.lead, helpers: mac.sent[0].body.helpers, cwd: mac.sent[0].body.cwd, text: mac.sent[0].body.text },
    { lead: "codex", helpers: ["claude"], cwd: "/work/app", text: "Ship pagination with tests" },
  );
  // The lead's chat opens.
  await dom.waitFor(() => $(".as-page"));
  assert.deepEqual(dom.errors, []);
});

// No team bridge on the computer (Windows has none yet): Team is not offered,
// rather than offered and failing with "Restart Reach" (docs/parity/AUDIT.md #14).
test("a computer that can't run teams offers no Team in a new chat", async () => {
  await home([codexSession(), claudeSession()], both(), { teamsReady: false });
  await click(await dom.waitFor(() => button("New chat")));
  await dom.waitFor(() => $(".chat-create-sheet"));
  await click(button("Add"));
  assert.ok($$('[role="menuitemcheckbox"]').length > 0, "the Add menu is open");
  assert.equal($$('[role="menuitemcheckbox"]').find((b) => b.textContent.startsWith("Team")), undefined);
  assert.deepEqual(dom.errors, []);
});

test("the lead's chat shows its team at work, a helper's chat the way back, and Stop asks first", async (t) => {
  routes["/api/sessions/teams/team-1/stop"] = record("/api/sessions/teams/team-1/stop");
  t.after(() => delete routes["/api/sessions/teams/team-1/stop"]);
  mac.answers["/api/sessions/teams/team-1/stop"] = { stopped: true };
  mac.pages[`codex:${CODEX}`].items = [
    { id: "u1", role: "user", kind: "text", text: "Ship pagination" },
    { id: "tool1", role: "tool", kind: "tool", text: "reach_team: team_delegate", status: "completed" },
    { id: "a1", role: "assistant", kind: "text", text: "Claude Code is building it." },
  ];
  const opened = [];
  await open(codexSession(), both(), { teams: [teamOf()], onSelect: (s) => opened.push(s) });
  const strip = await dom.waitFor(() => $(".team-strip"));
  assert.match(strip.querySelector("small").textContent, /1 working · 10 left/);
  assert.deepEqual([...strip.querySelectorAll("li button")].map((b) => b.getAttribute("aria-label")), [
    "Check the tests, Claude Code, Done",
    "Add pagination, Claude Code, Working",
  ]);
  // The lead's hand-off reads as one, not as a tool's name.
  assert.match($(".as-run-head").textContent, /Handed off a task/);
  await click([...strip.querySelectorAll("li button")].find((b) => /Add pagination/.test(b.textContent)));
  assert.deepEqual([opened[0].agent, opened[0].id], ["claude", CLAUDE]);
  await click(strip.querySelector(".team-strip-stop"));
  assert.match(strip.textContent, /Stops its helpers at work/);
  assert.deepEqual(mac.sent, [], "nothing until the second tap");
  await click([...strip.querySelectorAll("button")].find((b) => b.textContent === "Stop team"));
  assert.equal(mac.sent[0].route, "/api/sessions/teams/team-1/stop");
  await views.splice(0)[0].unmount();
  // The helper's own chat: whose team, and the way back.
  const back = [];
  await open(claudeSession(), both(), { teams: [teamOf()], onSelect: (s) => back.push(s) });
  const badge = await dom.waitFor(() => $(".team-helper-badge"));
  assert.match(badge.textContent, /Working for Codex’s team.*Open lead/);
  await click(badge);
  assert.deepEqual([back[0].agent, back[0].id], ["codex", CODEX]);
  assert.deepEqual(dom.errors, []);
});

test("usage on All stays in the header, with limits and new chat a tap away", async () => {
  const soon = Date.now() + 3 * 3600 * 1000;
  const usage = (percent) => ({ available: true, updatedAt: Date.now(), windows: [{ id: "w", label: "Weekly", usedPercent: percent, resetsAt: soon, severity: "normal" }] });
  dom.window.localStorage.setItem("reach.chatAgent", "all");
  await home([codexSession(), claudeSession()], both({ usage: usage(30) }, { usage: usage(92) }));
  await dom.waitFor(() => $(".chat-hub"));
  assert.equal($(".usage-row"), null, "no duplicate usage banner");
  // The ring at the top is the agent closest to its limit, said in words to a screen reader.
  const ring = $$(".usage-button").find((b) => b.closest(".chat-mobile-tools"));
  assert.match(ring.getAttribute("aria-description"), /^Claude, 92% of Weekly used, resets/);
  assert.ok(ring.classList.contains("warning"));
  // The ring opens each agent's limits.
  await click(ring);
  const sheet = await dom.waitFor(() => $(".usage-sheet"));
  assert.deepEqual([...sheet.querySelectorAll(".usage-sheet-agent h3")].map((h) => h.textContent), ["Codex", "Claude"]);
  await click(sheet.querySelector(".chat-sheet-close"));
  // Use Codex: a new chat, in Codex.
  await click($(".chat-hub .chat-quick-new"));
  const create = await dom.waitFor(() => $(".chat-create-sheet"));
  assert.equal(create.querySelector(".chat-app-switch-current").getAttribute("aria-label"), "Change app, Codex selected");
  await click(create.querySelector(".chat-app-switch-current"));
  const tokens = [...create.querySelectorAll(".chat-app-switch-menu [role=menuitemradio]")];
  assert.equal(tokens.find((b) => b.getAttribute("aria-checked") === "true")?.getAttribute("aria-label"), "Codex");
  // Each agent's ring in New chat, so a long task starts where there's room.
  assert.match(tokens.find((b) => b.getAttribute("aria-label") === "Codex").getAttribute("aria-description"), /30% of Weekly used/);
  assert.equal(create.querySelectorAll(".usage-ring.warning").length, 1);
  assert.deepEqual(dom.errors, []);
});

test("an agent out of usage is Out on its ring, whatever its percent", async () => {
  dom.window.localStorage.setItem("reach.chatAgent", "claude");
  await home([claudeSession()], both({}, { usable: false, resetsAt: Date.now() + 3600000, usage: { available: true, windows: [{ id: "w", label: "Weekly", usedPercent: 40, resetsAt: null, severity: "normal" }] } }));
  const ring = await dom.waitFor(() => $$(".usage-button").find((b) => b.closest(".chat-mobile-tools")));
  assert.ok(ring.classList.contains("out"));
  assert.equal(ring.querySelector(".usage-pill").textContent, "Out");
  // Out, not when it comes back (that's for almost out): said in words instead.
  assert.match(ring.getAttribute("aria-description"), /out of usage, resets/);
  assert.deepEqual(dom.errors, []);
});

test("the All page lists teams at work, and their reports stay out of Relays", async () => {
  dom.window.localStorage.setItem("reach.chatAgent", "all");
  const report = { ...relayOf({ id: "r9", steps: [{ kind: "report", to: { agent: "codex", id: CODEX } }], chain: [{ agent: "claude", id: CLAUDE, title: "Team · Add pagination" }] }) };
  await home([codexSession(), claudeSession()], both(), { teams: [teamOf()], relays: [report] });
  const card = await dom.waitFor(() => $(".hub-teams"));
  assert.match(card.textContent, /Ship pagination.*Codex leads · 1 helper working/);
  assert.equal($(".hub-relays"), null);
  assert.deepEqual(dom.errors, []);
});

// The All page across every paired computer (src/fleet-chats.ts). Stand-ins:
// Studio answers; Attic is away; Lab keeps its chats from this phone (403);
// Office's live connection turned this phone away. Each stand-in is told
// apart by the address the phone asked.
const STUDIO = "22222222-3333-4444-8555-666666666666";
const studio = { id: "studio", name: "Studio", url: "https://studio.test", token: "studio-token", platform: "darwin" };
const attic = { id: "attic", name: "Attic", url: "https://attic.test", token: "attic-token", platform: "darwin" };
const lab = { id: "lab", name: "Lab", url: "https://lab.test", token: "lab-token", platform: "linux" };
const office = { id: "office", name: "Office", url: "https://office.test", token: "office-token", platform: "darwin" };
const tokenAt = Object.fromEntries([peer, studio, attic, lab, office].map((p) => [p.url, `Bearer ${p.token}`]));
// A route as each computer answers it: Attic fails the way a browser does
// when a computer is away; Lab says no.
const byComputer = (answers) => (init, href) => {
  if (href.origin === attic.url) throw new TypeError("Failed to fetch");
  if (href.origin === lab.url) return Response.json({ error: "This credential does not grant admin access." }, { status: 403 });
  return answers[href.origin]?.(init, href) ?? {};
};
// Every request the phone made: where to, and the credentials it carried.
const watchRequests = (t) => {
  const plain = globalThis.fetch;
  const requests = [];
  globalThis.fetch = (url, init = {}) => {
    const href = new URL(url, dom.window.location.href);
    requests.push({ origin: href.origin, path: href.pathname, authorization: new Headers(init.headers).get("Authorization") });
    return plain(url, init);
  };
  t.after(() => (globalThis.fetch = plain));
  return requests;
};
// No computer ever gets another's credentials.
const ownCredentialsOnly = (requests) => {
  for (const { origin, authorization } of requests) if (authorization) assert.equal(authorization, tokenAt[origin], `credentials sent to ${origin}`);
};

test("the All page covers every paired computer: one search and one projects list, each row on its computer", async (t) => {
  const now = Date.now();
  // Studio's clock runs a little ahead of this one.
  const later = now + 7000;
  const requests = watchRequests(t);
  const opened = [];
  const plainList = routes["/api/sessions"];
  Object.assign(routes, {
    "/api/sessions": byComputer({
      [studio.url]: () => ({
        version: "s1",
        errors: {},
        sessions: [
          claudeSession({ id: STUDIO, title: "Tune the build", cwd: "/work/app", updatedAt: now - 500 }),
          codexSession({ id: NEW, title: "Draft release notes", cwd: "/work/site", updatedAt: now - 90000 }),
        ],
      }),
    }),
    "/api/sessions/activity": byComputer({
      [peer.url]: () => ({
        chats: [],
        overlaps: [
          {
            file: "/work/app/src/auth.ts",
            chats: [
              { agent: "codex", id: CODEX, title: "Fix login", at: now },
              { agent: "claude", id: CLAUDE, title: "Refactor auth", at: now },
            ],
          },
        ],
      }),
      [studio.url]: () => ({ chats: [{ agent: "claude", id: STUDIO, title: "Tune the build", cwd: "/work/app", files: [{ file: "/work/app/build.mjs", at: later }] }], overlaps: [] }),
    }),
    "/api/sessions/search": byComputer({
      [peer.url]: () => ({
        partial: false,
        results: [{ agent: "codex", id: CODEX, role: "user", at: now - 6000, snippet: "…clear the cache first…", title: "Fix login", cwd: "/work/app", listed: true }],
      }),
      [studio.url]: () => ({
        partial: false,
        results: [{ agent: "claude", id: STUDIO, role: "assistant", at: later - 3000, snippet: "…the build cache was stale…", title: "Tune the build", cwd: "/work/app", listed: true }],
      }),
    }),
  });
  t.after(() => {
    for (const r of ["/api/sessions/activity", "/api/sessions/search"]) delete routes[r];
    routes["/api/sessions"] = plainList;
  });
  dom.window.localStorage.setItem("reach.chatAgent", "all");
  await mount(
    React.createElement(EverythingChat, {
      peer,
      feed: {
        sessions: [codexSession({ updatedAt: now - 1000 }), claudeSession({ updatedAt: now - 2000 })],
        errors: {},
        health: both(),
        failure: "",
        relays: [],
        reload: async () => {},
        recheck: () => {},
      },
      computers: [peer, studio, attic, lab, office],
      connections: { [office.id]: { state: "denied", devices: [] } },
      onOpenOn: (computer, chat) => opened.push([computer.id, chat.agent, chat.id]),
    }),
  );
  // Who isn't here, and why; the page names the computers it covers.
  const note = await dom.waitFor(() => $(".hub-fleet-note"));
  await dom.waitFor(() => note.textContent === "Attic didn’t answer. Office needs this phone paired again. Lab doesn’t share its chats with this phone.");
  assert.equal($(".chat-hub .chat-companion-copy"), null, "no introductory block above the chats");
  // One projects list: the same folder on two computers is two projects.
  const projects = await dom.waitFor(() => ($$(".hub-project").length === 3 ? $$(".hub-project") : null));
  assert.deepEqual(
    projects.map((p) => p.getAttribute("aria-label")),
    ["app conversations on Studio", "app conversations on Mac", "site conversations on Studio"],
  );
  assert.deepEqual(projects.map((p) => p.querySelector("h2 .hub-computer").textContent), ["Studio", "Mac", "Studio"]);
  await dom.waitFor(() => /Tune the build.*Changed build\.mjs/.test(projects[0].textContent));
  // Two chats changing one file is the Mac's warning only: Studio's folder is on another disk.
  await dom.waitFor(() => projects[1].querySelector(".hub-overlap"));
  assert.match(projects[1].querySelector(".hub-overlap").textContent, /src\/auth\.ts changed by Codex \(“Fix login”\) and Claude Code \(“Refactor auth”\)/);
  assert.equal(projects[0].querySelector(".hub-overlap"), null);
  // One search: every computer's chats, newest first, each on its computer.
  await click($('.chat-hub .chat-mobile-tools [aria-label="Search chats"]'));
  await typeInto($('input[aria-label="Search all chats"]'), "cache");
  const hits = await dom.waitFor(() => ($$(".hub-hit").length === 2 && $(".hub-results .hub-note.bad") ? $$(".hub-hit") : null));
  assert.deepEqual(hits.map((h) => h.querySelector(".hub-computer").textContent), ["Studio", "Mac"]);
  assert.match(hits[0].textContent, /Tune the build.*Claude Code: …the build cache was stale…/);
  assert.equal($(".hub-results .hub-note.bad").textContent, "Attic didn’t answer.");
  // A chat on Studio goes to Studio (App switches computers); one here opens here.
  await click(hits[0]);
  assert.deepEqual(opened, [["studio", "claude", STUDIO]]);
  await click(hits[1]);
  await dom.waitFor(() => $(".as-page"));
  assert.match($(".as-title strong").textContent, /Fix login/);
  // Each computer was asked with its own credentials only; Office, which
  // turned this phone away, wasn't asked at all.
  ownCredentialsOnly(requests);
  assert.ok(requests.some((r) => r.origin === studio.url) && requests.some((r) => r.origin === attic.url) && requests.some((r) => r.origin === lab.url));
  assert.ok(!requests.some((r) => r.origin === office.url));
  // Lab said no once per question, and wasn't asked again; no computer was asked for a journal.
  assert.ok(requests.filter((r) => r.origin === lab.url).length <= 3, "Lab: asked once each for its list, activity and usage");
  assert.ok(!requests.some((r) => r.path === "/api/sessions/journal"));
  assert.deepEqual(dom.errors, []);
});

test("a chat on another computer, opened from the All page, switches Reach to that computer and opens there", async (t) => {
  const now = Date.now();
  const requests = watchRequests(t);
  const computers = [peer, studio];
  const at = (href) => computers.find((p) => p.url === href.origin);
  const device = (p) => ({
    id: p.id,
    name: p.name,
    platform: "darwin",
    arch: "arm64",
    release: "25.0",
    roots: [],
    memory: { total: 1, free: 1 },
    uptime: 1,
    network: { connected: true, peers: [] },
    capabilities: { files: true, terminal: true, apps: true, screen: true, codex: false },
  });
  const saved = { ...routes };
  t.after(() => {
    for (const key of Object.keys(routes)) if (!(key in saved)) delete routes[key];
    Object.assign(routes, saved);
  });
  // Studio's Reach stops answering for a while (its chats were listed just before).
  let studioAway = false;
  Object.assign(routes, {
    "/api/device": (init, href) =>
      at(href) === studio && studioAway ? Response.json({ error: "Reach is restarting." }, { status: 503 }) : device(at(href)),
    "/api/terminals": () => ({ sessions: [] }),
    "/api/codex": () => ({ sessions: [] }),
    "/api/activity": () => ({ activities: [] }),
    "/api/sessions/health": () => ({ agents: both() }),
    "/api/sessions": (init, href) => ({
      version: at(href).id,
      errors: {},
      sessions:
        at(href) === studio
          ? [claudeSession({ id: STUDIO, title: "Tune the build", cwd: "/work/site", updatedAt: now })]
          : [codexSession({ updatedAt: now - 1000 }), claudeSession({ updatedAt: now - 2000 })],
    }),
    "/api/sessions/journal": () => ({ events: [], waiting: [], now }),
    "/api/sessions/activity": () => ({ chats: [], overlaps: [] }),
    [`/api/sessions/claude/${STUDIO}`]: (init, href) =>
      at(href) === studio
        ? { session: claudeSession({ id: STUDIO, title: "Tune the build", cwd: "/work/site" }), items: [] }
        : Response.json({ error: "No such chat on this computer." }, { status: 404 }),
    // A long poll, as the others here: answered at once, it would be asked again at once.
    [`/api/sessions/claude/${STUDIO}/live`]: async () => (await settle(60), idleLive()),
  });
  // Live connections are beside the point here; none may leave this harness.
  const socket = globalThis.WebSocket;
  globalThis.WebSocket = class {
    close() {}
    send() {}
  };
  t.after(() => (globalThis.WebSocket = socket));
  dom.window.localStorage.setItem("reach.devices", JSON.stringify(computers));
  dom.window.localStorage.setItem("reach.active", "mac");
  dom.window.localStorage.setItem("reach.chatAgent", "all");
  dom.window.sessionStorage.setItem("reach.place", JSON.stringify({ peer: "mac", page: "sessions" }));
  const { default: App } = await dom.load("/src/App.tsx");
  await mount(React.createElement(App));
  // Studio's chat is on the Mac's All page, marked as Studio's.
  const studioCard = () => $('.chat-card[aria-label="Tune the build, Claude Code, on Studio"]');
  // Tapped while Studio doesn't answer: Reach goes to Studio and says so. Picking
  // the Mac then keeps you on the Mac; the chat waiting for Studio doesn't
  // pull you back once the Mac has loaded.
  studioAway = true;
  await click(await dom.waitFor(studioCard, 15000));
  await dom.waitFor(() => dom.window.localStorage.getItem("reach.active") === "studio" && /out of reach/.test(dom.document.body.textContent));
  await click($('nav.fleet-switcher button[title="Mac"]'));
  await dom.waitFor(() => $(".chat-hub") && studioCard());
  await settle(300);
  assert.equal(dom.window.localStorage.getItem("reach.active"), "mac");
  assert.equal($(".as-page"), null);
  // Studio back: the same tap switches and opens the chat there.
  studioAway = false;
  await click(studioCard());
  // Reach is on Studio now, with the chat open there.
  await dom.waitFor(() => /Tune the build/.test($(".as-page .as-title strong")?.textContent || ""), 15000);
  assert.equal(dom.window.localStorage.getItem("reach.active"), "studio");
  // The chat opens from Studio's list at once, then reads itself from Studio.
  const reads = await dom.waitFor(() => {
    const found = requests.filter((r) => r.path === `/api/sessions/claude/${STUDIO}`);
    return found.length ? found : null;
  });
  assert.deepEqual([...new Set(reads.map((r) => r.origin))], [studio.url], "read from Studio only");
  ownCredentialsOnly(requests);
  assert.deepEqual(dom.errors, []);
});

test("Chat starts on All until you pick an app, then keeps the one you picked", async () => {
  const shownApp = () => $(".chat-current-name")?.textContent;
  // Nothing picked yet: every agent's chats together.
  await home([codexSession(), claudeSession()]);
  await dom.waitFor(() => $(".chat-hub"));
  assert.equal(shownApp(), "All");
  // Claude Code picked (the app menu at the top): Chat opens there next time.
  await click($(".chat-app-current"));
  await click($$('[role="menuitemradio"]').find((b) => b.getAttribute("aria-label") === "Claude Code"));
  assert.equal(dom.window.localStorage.getItem("reach.chatAgent"), "claude");
  await views.splice(0)[0].unmount();
  await home([codexSession(), claudeSession()]);
  await dom.waitFor(() => $(".chat-library") && !$(".chat-hub"));
  assert.equal(shownApp(), "Claude");
  await views.splice(0)[0].unmount();
  // The app picked isn't here anymore: back to All.
  dom.window.localStorage.setItem("reach.chatAgent", "cursor");
  await home([codexSession(), claudeSession()]);
  await dom.waitFor(() => $(".chat-hub"));
  assert.equal(dom.window.localStorage.getItem("reach.chatAgent"), "all");
  assert.deepEqual(dom.errors, []);
});

// Opening a chat from All switched the list to that chat's app (and kept it):
// Back landed on Codex. The phone's back gesture left Reach instead of
// closing the chat.
test("a chat opened from All goes back to All, by Back or the phone's back gesture", async () => {
  const shownApp = () => $(".chat-current-name")?.textContent;
  const history = dom.window.history;
  dom.window.localStorage.setItem("reach.chatAgent", "all");
  await home([codexSession(), claudeSession()]);
  const card = () => $$(".chat-hub .chat-card").find((c) => /Fix login/.test(c.textContent));
  await click(await dom.waitFor(card));
  await dom.waitFor(() => $(".as-page"));
  assert.equal(history.state?.reachChat, true, "the open chat is a history entry");
  await click(button("Back to previous view"));
  await dom.waitFor(() => $(".chat-hub"));
  assert.equal(shownApp(), "All");
  assert.equal(dom.window.localStorage.getItem("reach.chatAgent"), "all");
  await dom.waitFor(() => !history.state?.reachChat);
  // The back gesture closes it, and the list is All.
  await click(await dom.waitFor(card));
  await dom.waitFor(() => $(".as-page") && history.state?.reachChat);
  history.back();
  await dom.waitFor(() => $(".chat-hub") && !$(".as-page"));
  assert.equal(shownApp(), "All");
  // An app picked in New chat is the sheet's: closed, the list is still All.
  await click(button("New chat"));
  const sheet = await dom.waitFor(() => $(".chat-create-sheet"));
  await click(sheet.querySelector(".chat-app-switch-current"));
  await click(sheet.querySelector('.chat-app-switch-menu [aria-label="Claude Code"]'));
  await dom.waitFor(() => sheet.querySelector("textarea")?.getAttribute("aria-label") === "New Claude Code chat");
  await click(button("Close new conversation"));
  await dom.waitFor(() => !$(".chat-create-sheet"));
  assert.equal(shownApp(), "All");
  assert.equal(dom.window.localStorage.getItem("reach.chatAgent"), "all");
  assert.deepEqual(dom.errors, []);
});

test("two chats with the same name changing one file read as two chats, not one name twice", async (t) => {
  const now = Date.now();
  routes["/api/sessions/activity"] = () => ({
    chats: [],
    overlaps: [
      {
        file: "/work/app/docs/notes.md",
        chats: [
          { agent: "claude", id: CLAUDE, title: "Refactor auth", at: now },
          { agent: "claude", id: NEW, title: "Refactor auth", at: now },
        ],
      },
    ],
  });
  t.after(() => delete routes["/api/sessions/activity"]);
  await home([claudeSession(), claudeSession({ id: NEW }), codexSession()]);
  const warning = await dom.waitFor(() => $(".hub-overlap"));
  assert.equal(warning.closest("details").open, false, "shared edits are collapsed by default");
  assert.equal(warning.textContent, "docs/notes.md changed by two Claude Code chats named “Refactor auth” in the last half hour.");
  assert.deepEqual(dom.errors, []);
});

test("auto-continue can be enabled from the chat menu and cancelled", async t => {
  routes["/api/sessions/relays"] = record("/api/sessions/relays");
  routes["/api/sessions/relays/r1/cancel"] = record("/api/sessions/relays/r1/cancel");
  t.after(() => {
    delete routes["/api/sessions/relays"];
    delete routes["/api/sessions/relays/r1/cancel"];
  });
  mac.answers["/api/sessions/relays"] = { relay: relayOf({ trigger: "usage", priority: ["codex", "claude"] }) };
  mac.answers["/api/sessions/relays/r1/cancel"] = { cancelled: true };
  await open(codexSession(), both());
  await click(await dom.waitFor(() => button("More")));
  // Another agent, each row named by when (Oct 9: "Hand off and continue in are confusing").
  const menu = await dom.waitFor(() => $(".as-details"));
  assert.equal(menu.querySelector(".as-menu-section"), null);
  const rows = [...menu.querySelectorAll('[role="menuitem"]')].map(b => b.textContent.trim());
  assert.deepEqual(rows.slice(0, 3), ["Rename", "Fork chat…", "Automation"]);
  assert.equal(rows.some(r => r === "Hand off" || r === "Auto-continue" || r === "Continue in…"), false);
  await click(button("Automation"));
  await click($$(".relay-menu-item").find(b => b.textContent.includes("If usage runs out")));
  const sheet = await dom.waitFor(() => $(".relay-sheet"));
  assert.equal(sheet.querySelector("h2").textContent, "If usage runs out");
  // Two choices; switching shows the order (this chat included, it waits).
  assert.deepEqual($$(".continue-choice strong").map(n => n.textContent), ["Continue here", "Switch provider"]);
  await click(choice("Switch provider"));
  assert.match(sheet.textContent, /This chat · when it's back/);
  assert.equal(mac.sent.length, 0);
  await click(button("Move Claude Code up"));
  await click(button("Turn on"));
  // On: a small sign by the chat's name, no row above the box.
  await dom.waitFor(() => $(".as-auto-on"));
  assert.equal($(".relay-strip"), null);
  assert.deepEqual(mac.sent[0], { route: "/api/sessions/relays", body: {
    from: { agent: "codex", id: CODEX }, priority: ["claude", "codex"], trigger: "usage",
  } });
  assert.deepEqual(JSON.parse(dom.window.localStorage.getItem("reach-continue-priority:mac")), ["claude", "codex"]);
  assert.equal(dom.window.localStorage.getItem("reach-continue-mode:mac"), "switch");
  // The menu says On; its sheet says where it goes and turns it off.
  await click(button("More"));
  await click(button("Automation"));
  const item = await dom.waitFor(() => $$(".relay-menu-item").find(b => b.textContent.includes("If usage runs out")));
  assert.equal(item.querySelector(".relay-menu-value").textContent, "On");
  await click(item);
  const on = await dom.waitFor(() => $(".continue-on"));
  assert.match(on.textContent, /^OnUntil /);
  // Its own order, not the one this device remembers; nothing to save yet.
  assert.deepEqual($$(".continue-priority strong").map(n => n.textContent), ["Codex", "Claude Code"]);
  assert.equal(button("Save order"), undefined);
  await click(button("Turn off"));
  await dom.waitFor(() => !$(".as-auto-on"));
  assert.equal(mac.sent.at(-1).route, "/api/sessions/relays/r1/cancel");
  assert.equal($(".relay-strip"), null);
  assert.deepEqual(dom.errors, []);
});

test("auto-continue's order changes while it's on: Save order puts a new one in its place", async t => {
  routes["/api/sessions/relays"] = record("/api/sessions/relays");
  routes["/api/sessions/relays/r1/cancel"] = record("/api/sessions/relays/r1/cancel");
  t.after(() => {
    delete routes["/api/sessions/relays"];
    delete routes["/api/sessions/relays/r1/cancel"];
  });
  const armed = relayOf({ trigger: "usage", priority: ["codex", "claude"] });
  mac.answers["/api/sessions/relays"] = { relay: relayOf({ id: "r2", trigger: "usage", priority: ["claude", "codex"] }) };
  mac.answers["/api/sessions/relays/r1/cancel"] = { cancelled: true };
  await open(codexSession(), both(), { relays: [armed] });
  await dom.waitFor(() => $(".as-auto-on"));
  await click(button("More"));
  await click(button("Automation"));
  await click(await dom.waitFor(() => $$(".relay-menu-item").find(b => b.textContent.includes("If usage runs out"))));
  await dom.waitFor(() => $(".continue-on"));
  assert.deepEqual($$(".continue-priority strong").map(n => n.textContent), ["Codex", "Claude Code"]);
  await click(button("Move Claude Code up"));
  await click(button("Save order"));
  await dom.waitFor(() => !$(".relay-sheet"));
  assert.deepEqual(mac.sent.map(m => m.route), ["/api/sessions/relays/r1/cancel", "/api/sessions/relays"]);
  assert.deepEqual(mac.sent[1].body, { from: { agent: "codex", id: CODEX }, priority: ["claude", "codex"], trigger: "usage" });
  assert.ok($(".as-auto-on"), "still on, with the new order");
  assert.deepEqual(JSON.parse(dom.window.localStorage.getItem("reach-continue-priority:mac")), ["claude", "codex"]);
  assert.deepEqual(dom.errors, []);
});

test("a new order that can't start says auto-continue is off and offers to enable it", async t => {
  routes["/api/sessions/relays"] = () => new Response(JSON.stringify({ error: "Claude Code is signed out." }), { status: 400, headers: { "content-type": "application/json" } });
  routes["/api/sessions/relays/r1/cancel"] = record("/api/sessions/relays/r1/cancel");
  t.after(() => {
    delete routes["/api/sessions/relays"];
    delete routes["/api/sessions/relays/r1/cancel"];
  });
  mac.answers["/api/sessions/relays/r1/cancel"] = { cancelled: true };
  await open(codexSession(), both(), { relays: [relayOf({ trigger: "usage", priority: ["codex", "claude"] })] });
  await click(await dom.waitFor(() => button("More")));
  await click(button("Automation"));
  await click(await dom.waitFor(() => $$(".relay-menu-item").find(b => b.textContent.includes("If usage runs out"))));
  await dom.waitFor(() => $(".continue-on"));
  await click(button("Move Claude Code up"));
  await click(button("Save order"));
  const said = await dom.waitFor(() => $(".relay-sheet [role=alert]"));
  assert.match(said.textContent, /^Auto-continue is off: /);
  assert.ok(button("Turn on"), "the new order is a tap away");
  assert.equal($(".continue-on"), null);
  assert.equal($(".as-auto-on"), null);
});

test("waiting for a provider keeps auto-continue enabled in the usage panel", async () => {
  await open(codexSession(), both(), { relays: [relayOf({ trigger: "usage", priority: ["codex", "claude"], holding: true })] });
  await dom.waitFor(() => $(".usage-auto-continue.on"));
  assert.equal($(".relay-row"), null);
  assert.equal($(".as-auto-on"), null);
  await click($(".usage-auto-continue"));
  await dom.waitFor(() => $(".continue-on"));
  assert.equal(choice("Switch provider").getAttribute("aria-checked"), "true");
  assert.deepEqual(dom.errors, []);
});

for (const platform of ["darwin", "win32"]) {
  test(`Claude usage controls keep their layout and enabled state through on/off (${platform}, mocked host)`, async t => {
    routes["/api/sessions/relays"] = record("/api/sessions/relays");
    routes["/api/sessions/relays/r1/cancel"] = record("/api/sessions/relays/r1/cancel");
    t.after(() => {
      delete routes["/api/sessions/relays"];
      delete routes["/api/sessions/relays/r1/cancel"];
    });
    const waiting = relayOf({ trigger: "usage", priority: ["claude"], steps: [], holding: true,
      chain: [{ agent: "claude", id: CLAUDE, title: "Refactor auth" }] });
    mac.answers["/api/sessions/relays"] = { relay: waiting };
    mac.answers["/api/sessions/relays/r1/cancel"] = { cancelled: true };
    await open(claudeSession(), both({}, { usable: false, resetsAt: Date.now() + 3600000 }), { peer: { ...peer, platform } });
    const auto = await dom.waitFor(() => $(".usage-auto-continue"));
    assert.equal(auto.getAttribute("aria-pressed"), "false");
    assert.equal(auto.textContent, "Auto-continue", "the control explains itself before it is enabled");
    assert.equal(auto.getAttribute("aria-label"), "Auto-continue, off. Opens settings");
    assert.ok($(".usage-panel").contains($(".usage-strip")));
    assert.ok($(".usage-panel").contains($(".usage-continue")));
    await click(auto);
    await click(await dom.waitFor(() => button("Turn on")));
    await dom.waitFor(() => $(".usage-auto-continue.on"));
    assert.equal($(".usage-auto-continue"), auto, "the same button stays in place");
    assert.equal(auto.getAttribute("aria-label"), "Auto-continue, on. Opens settings");
    assert.equal(auto.textContent, "Auto-continue", "the visible label stays in place when enabled");
    assert.ok(auto.querySelector(".usage-auto-check"), "a check communicates enabled state along with color");
    assert.equal(auto.getAttribute("aria-pressed"), "true");
    assert.equal($(".relay-row"), null, "no extra provider route or waiting copy");
    assert.deepEqual(mac.sent[0].body, { from: { agent: "claude", id: CLAUDE }, priority: ["claude"], trigger: "usage" });
    await click(auto);
    await dom.waitFor(() => $(".continue-on"));
    await click(button("Turn off"));
    await dom.waitFor(() => !$(".relay-sheet"));
    assert.equal(auto.getAttribute("aria-pressed"), "false");
    assert.equal(auto.textContent, "Auto-continue");
    assert.equal(auto.querySelector(".usage-auto-check"), null);
    assert.equal(auto.classList.contains("on"), false);
    assert.equal($(".relay-row"), null);
    assert.equal(mac.sent.at(-1).route, "/api/sessions/relays/r1/cancel");
    assert.deepEqual(dom.errors, []);
  });
}

test("a chat that is already a continuation offers no auto-continue", async () => {
  await open(codexSession({ movedFrom: { agent: "claude", id: CLAUDE, title: "Refactor auth" } }), both());
  await click(await dom.waitFor(() => button("More")));
  await dom.waitFor(() => $$(".relay-menu-item").length);
  assert.equal($$(".relay-menu-item").some(b => b.textContent.includes("If usage runs out")), false);
  assert.deepEqual(dom.errors, []);
});

// An auto-continue the computer still holds from an older Reach can name
// OpenClaw or Gemini CLI, which Reach no longer continues in (Dec 7). Shown,
// they were rows nothing could do; saved again, the computer refused the whole
// order ("Choose this chat, or providers in priority order."). They are
// dropped on the way in instead.
test("an order held for an app Reach no longer continues in is dropped, not shown or saved", async t => {
  routes["/api/sessions/relays"] = record("/api/sessions/relays");
  routes["/api/sessions/relays/r1/cancel"] = record("/api/sessions/relays/r1/cancel");
  t.after(() => {
    delete routes["/api/sessions/relays"];
    delete routes["/api/sessions/relays/r1/cancel"];
  });
  const stale = relayOf({ trigger: "usage", priority: ["claude", "openclaw", "codex", "gemini"] });
  mac.answers["/api/sessions/relays"] = { relay: relayOf({ id: "r2", trigger: "usage", priority: ["codex", "claude"] }) };
  mac.answers["/api/sessions/relays/r1/cancel"] = { cancelled: true };
  await open(codexSession(), both(), { relays: [stale] });
  await dom.waitFor(() => $(".as-auto-on"));
  await click(button("More"));
  await click(button("Automation"));
  await click(await dom.waitFor(() => $$(".relay-menu-item").find(b => b.textContent.includes("If usage runs out"))));
  await dom.waitFor(() => $(".continue-priority"));
  assert.deepEqual($$(".continue-priority strong").map(n => n.textContent), ["Claude Code", "Codex"]);
  assert.equal(button("Use OpenClaw"), undefined);
  assert.equal(button("Use Gemini CLI"), undefined);
  await click(button("Move Codex up"));
  await click(button("Save order"));
  await dom.waitFor(() => mac.sent.some(m => m.route === "/api/sessions/relays"));
  assert.deepEqual(mac.sent.find(m => m.route === "/api/sessions/relays").body.priority, ["codex", "claude"],
    "nothing gone goes back to the computer");
  assert.deepEqual(dom.errors, []);
});

test("auto-continue remembers the selected priority and requires another available provider", async () => {
  dom.window.localStorage.setItem("reach-continue-priority:mac", JSON.stringify(["claude", "codex"]));
  await open(codexSession(), both());
  await click(await dom.waitFor(() => button("More")));
  await click(button("Automation"));
  await click($$(".relay-menu-item").find(b => b.textContent.includes("If usage runs out")));
  await dom.waitFor(() => $(".continue-priority"));
  assert.deepEqual($$(".continue-priority strong").map(n => n.textContent), ["Claude Code", "Codex"]);
  assert.equal(button("Turn on").disabled, false);
  await click($("input[aria-label='Use Claude Code']"));
  assert.equal(button("Turn on").disabled, true);
  assert.equal($("input[aria-label='Use Codex']").disabled, true);
  assert.equal(mac.sent.length, 0);
});
