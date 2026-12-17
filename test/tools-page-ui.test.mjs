import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { startDom, settle } from "./dom/harness.mjs";
let dom, ToolsPage, PinnedTools, usePinnedTools, ShortcutLifeContext, workspaceCapabilities;
before(async () => {
  dom = await startDom({ mobile: true });
  ({
    default: ToolsPage,
    PinnedTools,
    usePinnedTools,
    ShortcutLifeContext,
  } = await dom.load("/src/ToolsPage.tsx"));
  ({ workspaceCapabilities } = await dom.load("/src/capabilities.ts"));
});
after(async () => dom?.close());
const features = (platform, scopes) =>
  workspaceCapabilities({
    platform,
    capabilities: { files: true, terminal: true, screen: true },
    ...(scopes && { access: { kind: "guest", scopes } }),
  });
// Chat is a tab (Nov 28), so Tools doesn't list it again.
test("Tools works for Mac and Windows, without Chat (a tab), and access enforced", async () => {
  for (const platform of ["darwin", "win32"]) {
    for (const [scopes, expected] of [
      [undefined, ["Files", "Terminal", "Agents & people"]],
      [["files:read"], ["Files"]],
      [["terminal"], ["Terminal"]],
      [["screen"], []],
    ]) {
      const calls = [];
      const view = await dom.render(
        dom.React.createElement(ToolsPage, {
          features: features(platform, scopes),
          pinned: [],
          onTogglePin: () => {},
          onNavigate: (id) => calls.push(id),
        }),
      );
      assert.equal(view.container.querySelector("dialog"), null);
      const links = [...view.container.querySelectorAll(".tool-open")];
      assert.deepEqual(
        links.map((b) => b.getAttribute("aria-label")),
        expected,
      );
      for (const link of links) link.click();
      assert.equal(calls.length, expected.length);
      if (!scopes) {
        assert.doesNotMatch(view.container.textContent, /Chat/);
        view.container.querySelector(".tools-invite").click();
        assert.equal(calls.at(-1), "invite:new");
      } else assert.equal(view.container.querySelector(".tools-invite"), null);
      if (!expected.length)
        assert.match(view.container.textContent, /No additional tools/);
      await view.unmount();
    }
  }
});
test("pinning gives inline feedback, persists on Home, and never bypasses another computer's access", async () => {
  localStorage.removeItem("reach.pinnedTools");
  const calls = [];
  function Workspace({ scopes }) {
    const { pinned, toggle } = usePinnedTools();
    const props = {
      features: features("win32", scopes),
      pinned,
      onNavigate: (id) => calls.push(id),
    };
    return dom.React.createElement(
      dom.React.Fragment,
      null,
      dom.React.createElement(ToolsPage, { ...props, onTogglePin: toggle }),
      dom.React.createElement(PinnedTools, props),
    );
  }
  let view = await dom.render(dom.React.createElement(Workspace));
  view.container.querySelector('[aria-label="Pin Terminal to Home"]').click();
  await settle();
  assert.match(
    view.container.querySelector('[role="status"]').textContent,
    /Terminal pinned to Home/,
  );
  assert.equal(
    view.container
      .querySelector('[aria-label="Unpin Terminal from Home"]')
      .getAttribute("aria-pressed"),
    "true",
  );
  view.container.querySelector(".home-pinned button").click();
  assert.deepEqual(calls, ["terminal"]);
  await view.unmount();
  view = await dom.render(
    dom.React.createElement(Workspace, { scopes: ["files:read"] }),
  );
  assert.equal(view.container.querySelector(".home-pinned"), null);
  await view.unmount();
  view = await dom.render(dom.React.createElement(Workspace));
  assert.match(
    view.container.querySelector(".home-pinned").textContent,
    /Terminal/,
  );
  view.container
    .querySelector('[aria-label="Unpin Terminal from Home"]')
    .click();
  await settle();
  assert.equal(view.container.querySelector(".home-pinned"), null);
  assert.deepEqual(JSON.parse(localStorage.getItem("reach.pinnedTools")), []);
  await view.unmount();
  assert.deepEqual(dom.errors, []);
});

test("Home shortcuts can be added, removed and reordered; hidden permissions keep their saved place", async () => {
  localStorage.setItem("reach.pinnedTools", JSON.stringify(["sessions", "terminal", "files", "sessions", "invalid"]));
  function Home({ scopes }) {
    const { pinned, toggle, move } = usePinnedTools();
    return dom.React.createElement(PinnedTools, { features: features("win32", scopes), pinned,
      onNavigate() {}, onTogglePin: toggle, onMove: move });
  }
  const names = () => [...dom.document.querySelectorAll(".shortcut-open span")].map(el => el.textContent);
  let view = await dom.render(dom.React.createElement(Home, { scopes: ["files:read", "terminal"] }));
  assert.deepEqual(names(), ["Terminal", "Files"]);
  view.container.querySelector('[aria-label="Edit shortcuts"]').click();
  await settle();
  assert.equal(view.container.querySelector('[aria-label="Move Terminal earlier"]').disabled, true);
  assert.equal(view.container.querySelector('[aria-label="Move Files later"]').disabled, true);
  view.container.querySelector('[aria-label="Move Files earlier"]').click();
  await settle();
  assert.deepEqual(JSON.parse(localStorage.getItem("reach.pinnedTools")), ["sessions", "files", "terminal"]);
  assert.match(view.container.querySelector('[role="status"]').textContent, /Files moved earlier/);
  assert.doesNotMatch(view.container.textContent, /Chat/);
  await view.unmount();
  view = await dom.render(dom.React.createElement(Home));
  assert.deepEqual(names(), ["Chat", "Files", "Terminal"], "saved order survives remount and a different grant");
  view.container.querySelector('[aria-label="Edit shortcuts"]').click();
  await settle();
  view.container.querySelector('[aria-label="Remove Terminal from Shortcuts"]').click();
  await settle();
  view.container.querySelector('[aria-label="Add Terminal to Shortcuts"]').click();
  await settle();
  view.container.querySelector('[aria-label="Done editing shortcuts"]').click();
  await settle();
  assert.deepEqual(names(), ["Chat", "Files", "Terminal"]);
  await view.unmount();
  localStorage.removeItem("reach.pinnedTools");
  view = await dom.render(dom.React.createElement(Home));
  assert.deepEqual(names(), [], "no tools are automatically pinned");
  view.container.querySelector(".shortcuts-add").click();
  await settle();
  assert.ok(view.container.querySelector('[aria-label="Add Chat to Shortcuts"]'));
  await view.unmount();
  assert.deepEqual(dom.errors, []);
});

// Home's Chat shortcut is alive: an amber count of the chats waiting for
// you, else a mint dot while an agent works; nothing when it's quiet.
test("a shortcut shows what waits for you, or that something is working", async () => {
  const render = (alive) =>
    dom.render(dom.React.createElement(PinnedTools, { features: features("darwin"), pinned: ["sessions", "files"], onNavigate() {}, alive }));
  const chat = (c) => c.querySelector(".shortcut-open");
  let view = await render({ sessions: { waiting: 3, working: true } });
  assert.equal(chat(view.container).getAttribute("aria-label"), "Chat, 3 waiting for you");
  assert.equal(chat(view.container).querySelector(".shortcut-badge").textContent, "3");
  assert.equal(view.container.querySelector(".shortcut-working"), null, "waiting comes first");
  assert.equal(view.container.querySelectorAll(".shortcut-badge").length, 1, "only Chat");
  await view.unmount();
  view = await render({ sessions: { waiting: 12 } });
  assert.equal(chat(view.container).querySelector(".shortcut-badge").textContent, "9+");
  await view.unmount();
  view = await render({ sessions: { working: true } });
  assert.equal(chat(view.container).getAttribute("aria-label"), "Chat, working");
  assert.ok(chat(view.container).classList.contains("working"));
  assert.ok(chat(view.container).querySelector(".shortcut-working"));
  await view.unmount();
  view = await render(undefined);
  assert.equal(chat(view.container).getAttribute("aria-label"), null);
  assert.equal(view.container.querySelector(".shortcut-badge, .shortcut-working"), null);
  await view.unmount();
  assert.deepEqual(dom.errors, []);
});

// Home tells its shortcuts what it knows: a terminal printing right now
// (from the circles) makes the Terminal shortcut breathe, beside Chat's own.
test("Home's terminal activity reaches the Terminal shortcut", async () => {
  const h = dom.React.createElement;
  const render = (working) =>
    dom.render(h(ShortcutLifeContext.Provider, { value: { terminal: { working } } },
      h(PinnedTools, { features: features("darwin"), pinned: ["terminal", "sessions"], onNavigate() {}, alive: { sessions: { waiting: 1 } } })));
  let view = await render(true);
  const [terminal, chat] = view.container.querySelectorAll(".shortcut-open");
  assert.equal(terminal.getAttribute("aria-label"), "Terminal, working");
  assert.ok(terminal.querySelector(".shortcut-working"));
  assert.equal(chat.getAttribute("aria-label"), "Chat, 1 waiting for you");
  await view.unmount();
  view = await render(false);
  assert.equal(view.container.querySelector(".shortcut-open").getAttribute("aria-label"), null);
  await view.unmount();
  assert.deepEqual(dom.errors, []);
});
