import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { startDom } from "./dom/harness.mjs";

// The chat list has to be readable at arm's length, not just dense: a
// 68px row on a phone, the title and its agent on separate lines with air
// between them, no hairline sliced across a rounded row, and a day's
// heading breaking the run up. These rules live at the end of
// chat-list.css on purpose — an earlier pass put the same selectors in a
// phone @media block and had them silently overridden by a later unscoped
// copy, so the test resolves the real cascade rather than reading one rule.

const root = fileURLToPath(new URL("..", import.meta.url));
const source = (file) => readFileSync(root + file, "utf8");

// Which @media / @container blocks hold on a 440x956 phone (an iPhone 16
// Pro Max in Safari, which is what Reach is checked on). The list sits in
// a container 404px wide at that width.
const PHONE = { width: 440, container: 404 };
function holds(prelude, at) {
  const width = prelude.startsWith("@container") ? at.container : at.width;
  return prelude
    .replace(/^@(media|container)\s*/, "")
    .split(",")
    .some((query) => {
      const q = query.trim().toLowerCase();
      if (/prefers-reduced-motion:\s*reduce/.test(q)) return false;
      if (/prefers-contrast|forced-colors|print/.test(q)) return false;
      if (/pointer:\s*coarse/.test(q) && !/width/.test(q)) return at === PHONE;
      let ok = true;
      for (const m of q.matchAll(/\((min|max)-width:\s*(\d+)px\)/g))
        ok &&= m[1] === "max" ? width <= Number(m[2]) : width >= Number(m[2]);
      // A coarse pointer and a touch screen are both true on the phone.
      return ok;
    });
}

// A desk, where the bar is part of the page and nothing floats over the
// list. The pointer is fine, so the phone's `(pointer: coarse)` is false.
const DESK = { width: 1440, container: 880 };
const forDesktop = (css) => flatten(css, DESK);

// Flattens a stylesheet to the rules that apply, keeping source order so the
// cascade stays the real one.
const forPhone = (css) => flatten(css, PHONE);
function flatten(css, where) {
  const out = [];
  let i = 0;
  while (i < css.length) {
    const mark = css.indexOf("@", i);
    const brace = css.indexOf("{", i);
    if (brace < 0) break;
    const conditional =
      mark >= 0 &&
      mark < brace &&
      /^@(media|container|supports)\b/.test(css.slice(mark, brace));
    const open = conditional ? mark : i;
    if (conditional) out.push(css.slice(i, mark));
    // Walk to the matching close brace.
    let depth = 0,
      j = brace;
    for (; j < css.length; j++) {
      if (css[j] === "{") depth++;
      else if (css[j] === "}" && --depth === 0) break;
    }
    if (conditional) {
      const prelude = css.slice(open, brace).trim();
      const body = css.slice(brace + 1, j);
      if (prelude.startsWith("@supports") || holds(prelude, where))
        out.push(flatten(body, where));
    } else {
      // An ordinary rule: copy it whole.
      out.push(css.slice(i, j + 1));
    }
    i = j + 1;
  }
  return out.join("\n");
}

// The markup ChatHub renders for Recent (src/ChatHub.tsx: renderRow and the
// day headings around it). The class names are checked against the
// component below, so this can't drift away from it unnoticed.
const ROW_CLASSES = [
  "chat-card",
  "chat-entry-logo",
  "chat-entry-copy",
  "hub-provider-name",
  "chat-entry-tail",
  "chat-card-time",
  "hub-day",
  "hub-recent",
];
const recentMarkup = `
<div class="app-shell"><div class="main-shell"><div class="main-content page-sessions">
  <div class="chat-library chat-hub">
    <section class="hub-recent">
      <h2 class="hub-day" id="day">Today</h2>
      <button class="chat-card ac-chat-card" id="first">
        <span class="chat-entry-logo" id="logo"></span>
        <span class="chat-entry-copy" id="copy">
          <strong id="title">Build Search UI Inspired Design</strong>
          <span class="hub-provider-name" id="who">Codex</span>
          <span class="chat-card-preview">Codex</span>
        </span>
        <span class="chat-entry-tail"><time class="chat-card-time" id="when">now</time></span>
      </button>
      <button class="chat-card ac-chat-card" id="second">
        <span class="chat-entry-logo"></span>
        <span class="chat-entry-copy"><strong>Delete all Nebius resources</strong>
        <span class="hub-provider-name">Codex</span></span>
        <span class="chat-entry-tail"><time class="chat-card-time">1m</time></span>
      </button>
    </section>
    <div class="hub-edge" id="edge"></div>
  </div>
</div></div></div>`;

function phonePage() {
  const css = [
    ":root { --bg: #101311; --panel: #191e1b; --border: #dbe9d416; --muted: #9fae9f; --text-strong: #eff1e6; --needs-you: #f2c46b; --lime: #b9efd4; --r-xs: 4px; --r-sm: 8px; --r-md: 12px; --r-lg: 16px; --r-pill: 999px; }",
    forPhone(source("/src/chat-list.css")),
    forPhone(source("/src/chat-hub.css")),
  ].join("\n");
  const dom = new JSDOM(
    `<!doctype html><html><head><style>${css}</style></head><body>${recentMarkup}</body></html>`,
  );
  const px = (id, prop) =>
    parseFloat(
      dom.window.getComputedStyle(dom.window.document.getElementById(id))[prop],
    ) || 0;
  const str = (id, prop) =>
    dom.window.getComputedStyle(dom.window.document.getElementById(id))[prop];
  return { dom, px, str, css };
}

test("a chat row on a phone has room to read: a 68px row, a gap under the title, and no hairline across it", () => {
  const { px, str } = phonePage();
  // The row is the touch target: well past Apple's 44pt minimum, and
  // between the 56 and 72 of Material's one- and two-line list items.
  assert.ok(
    px("first", "minHeight") >= 68,
    `row min-height was ${str("first", "minHeight")}, wanted at least 68px`,
  );
  assert.ok(
    px("first", "paddingTop") >= 12,
    `row padding-top was ${str("first", "paddingTop")}, wanted at least 12px`,
  );
  // The title and the agent under it must not touch.
  assert.ok(
    px("copy", "gap") >= 2,
    `title/agent gap was ${str("copy", "gap")}, wanted at least 2px`,
  );
  // Hierarchy comes from weight and colour, not from a bolder-is-better row.
  assert.equal(str("title", "fontWeight"), "500");
  assert.notEqual(str("who", "color"), str("title", "color"));
  // Nothing is drawn between rows: a 1px line across a rounded row clips
  // into arcs. Space separates them instead.
  assert.equal(
    px("second", "borderTopWidth"),
    0,
    "a rule is drawn between rows again",
  );
  assert.ok(
    px("day", "fontSize") >= 12,
    "the day heading is too small to read",
  );
});

test("nothing is set twice: the phone row rules win over every earlier copy", () => {
  // The trap this test exists for: an unscoped `.chat-library .chat-card`
  // block appended after the phone @media block, at equal specificity, used
  // to win and undo the phone rules. Whatever the file order, the resolved
  // value is what matters.
  const { px } = phonePage();
  assert.ok(px("first", "minHeight") >= 68);
  assert.ok(px("first", "gap") >= 12);
  assert.ok(px("logo", "height") >= 28, "the agent's mark shrank");
});

test("the list fades out under the floating bar instead of colliding with it", () => {
  const { dom } = phonePage();
  const style = dom.window.getComputedStyle(
    dom.window.document.getElementById("edge"),
  );
  assert.equal(
    style.display,
    "block",
    "no scroll-edge effect over the bottom bar",
  );
  assert.equal(style.position, "fixed");
  assert.equal(style.pointerEvents, "none");
  // Under the New chat pill (21) and the bottom bar (25), so it dims the
  // list and not them.
  assert.ok(
    Number(style.zIndex) < 21,
    `the scrim sits at z-index ${style.zIndex}, over the controls`,
  );
  // jsdom drops a gradient it can't parse (color-mix is inside this one), so
  // the fade itself is read from the rule that applies.
  assert.match(
    forPhone(source("/src/chat-hub.css")),
    /\.hub-edge\s*\{[^}]*linear-gradient/,
  );

  // On a desk, where nothing floats over the list, it isn't drawn at all.
  const wide = new JSDOM(
    `<!doctype html><html><head><style>${forDesktop(source("/src/chat-hub.css"))}</style></head>` +
      `<body><div class="hub-edge" id="edge"></div></body></html>`,
  );
  assert.equal(
    wide.window.getComputedStyle(wide.window.document.getElementById("edge"))
      .display,
    "none",
  );
});

test("only the list on screen draws the scroll edge", () => {
  // The pager mounts the next app's list beside this one mid-swipe; two
  // scrims would stack into a darker band.
  const tsx = source("/src/ChatHub.tsx");
  assert.ok(
    /\{active && <div className="hub-edge"/.test(tsx),
    "the scrim is drawn by a list that isn't on screen",
  );
});

test("Recent is grouped by the day a chat last moved", async (t) => {
  const dom = await startDom({ mobile: true, routes: {} });
  t.after(() => dom.close?.());
  const { chatDay, chatDays } = await dom.load("/src/ChatHub.tsx");
  // Midday where the test runs, so a day's worth of arithmetic can't slip
  // over a local midnight in one time zone and not another.
  const now = new Date(2026, 11, 4, 12, 0, 0).getTime();
  const day = 86400000;
  assert.equal(chatDay(now - 60000, now), "Today");
  assert.equal(chatDay(now - 3 * 3600000, now), "Today");
  assert.equal(chatDay(now - day, now), "Yesterday");
  assert.equal(chatDay(now - 3 * day, now), "Previous 7 days");
  assert.equal(chatDay(now - 9 * day, now), "Previous 30 days");
  assert.equal(chatDay(now - 60 * day, now), "Older");
  // A chat whose clock ran ahead still lands somewhere sensible.
  assert.equal(chatDay(now + 10 * 60000, now), "Today");

  const at = (ms) => ({ session: { updatedAt: ms } });
  const runs = chatDays(
    [
      at(now - 1000),
      at(now - 7200000),
      at(now - day),
      at(now - 2 * day),
      at(now - 40 * day),
    ],
    now,
  );
  assert.deepEqual(
    runs.map(({ day: name, rows }) => [name, rows.length]),
    [
      ["Today", 2],
      ["Yesterday", 1],
      ["Previous 7 days", 1],
      ["Older", 1],
    ],
  );
  // The headings keep the list's own newest-first order.
  assert.deepEqual(
    runs.map((r) => r.day),
    ["Today", "Yesterday", "Previous 7 days", "Older"],
  );
});

test("the row markup the styles are written against is the one ChatHub renders", () => {
  const tsx = source("/src/ChatHub.tsx");
  for (const name of ROW_CLASSES)
    // assert.ok, not assert.match: a failing match would print the whole
    // component into the report.
    assert.ok(
      new RegExp(`["\`\\s]${name}[\\s"\`]`).test(tsx),
      `ChatHub no longer renders .${name}`,
    );
});
