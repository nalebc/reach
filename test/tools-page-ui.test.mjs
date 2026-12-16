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
      [undefined, ["Files", "Workflows", "Settings", "Agents & people"]],
      [["files:read"], ["Files"]],
      [["terminal"], []],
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
  localStorage.setItem("reach.pinnedTools", "[]");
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
  view.container.querySelector('[aria-label="Pin Workflows to Home"]').click();
  await settle();
  assert.match(
    view.container.querySelector('[role="status"]').textContent,
    /Workflows pinned to Home/,
  );
  assert.equal(
    view.container
      .querySelector('[aria-label="Unpin Workflows from Home"]')
      .getAttribute("aria-pressed"),
    "true",
  );
  view.container.querySelector(".home-pinned button").click();
  assert.deepEqual(calls, ["workflows"]);
  await view.unmount();
  view = await dom.render(
    dom.React.createElement(Workspace, { scopes: ["files:read"] }),
  );
  assert.equal(view.container.querySelector(".home-pinned"), null);
  await view.unmount();
  view = await dom.render(dom.React.createElement(Workspace));
  assert.match(
    view.container.querySelector(".home-pinned").textContent,
    /Workflows/,
  );
  view.container
    .querySelector('[aria-label="Unpin Workflows from Home"]')
    .click();
  await settle();
  assert.equal(view.container.querySelector(".home-pinned"), null);
  assert.deepEqual(JSON.parse(localStorage.getItem("reach.pinnedTools")), []);
  await view.unmount();
  assert.deepEqual(dom.errors, []);
});

test("Home shortcuts can be added, removed and reordered; hidden permissions keep their saved place", async () => {
  localStorage.setItem("reach.pinnedTools", JSON.stringify(["sessions", "terminal", "settings", "files", "files", "invalid"]));
  function Home({ scopes }) {
    const { pinned, toggle, move } = usePinnedTools();
    return dom.React.createElement(PinnedTools, { features: features("win32", scopes), pinned,
      onNavigate() {}, onTogglePin: toggle, onMove: move });
  }
  const names = () => [...dom.document.querySelectorAll(".shortcut-open span")].map(el => el.textContent);
  let view = await dom.render(dom.React.createElement(Home, { scopes: ["files:read", "terminal"] }));
  assert.deepEqual(names(), ["Files"]);
  await view.unmount();
  view = await dom.render(dom.React.createElement(Home));
  assert.deepEqual(names(), ["Settings", "Files"]);
  for (const action of ["Edit shortcuts", "Move Files earlier", "Remove Settings from Shortcuts", "Add Workflows to Shortcuts", "Done editing shortcuts"]) {
    view.container.querySelector(`[aria-label="${action}"]`).click();
    await settle();
  }
  assert.deepEqual(names(), ["Files", "Workflows"]);
  assert.deepEqual(JSON.parse(localStorage.getItem("reach.pinnedTools")), ["files", "workflows"]);
  await view.unmount();
  localStorage.removeItem("reach.pinnedTools");
  view = await dom.render(dom.React.createElement(Home));
  assert.deepEqual(names(), ["Files", "Workflows", "Settings"]);
  await view.unmount();
  assert.deepEqual(dom.errors, []);
});

// Home's Workflows shortcut is alive: an amber count of the chats waiting for
// you, else a mint dot while an agent works; nothing when it's quiet.
test("a shortcut shows what waits for you, or that something is working", async () => {
  const render = (alive) =>
    dom.render(dom.React.createElement(PinnedTools, { features: features("darwin"), pinned: ["workflows", "files"], onNavigate() {}, alive }));
  const chat = (c) => c.querySelector(".shortcut-open");
  let view = await render({ workflows: { waiting: 3, working: true } });
  assert.equal(chat(view.container).getAttribute("aria-label"), "Workflows, 3 waiting for you");
  assert.equal(chat(view.container).querySelector(".shortcut-badge").textContent, "3");
  assert.equal(view.container.querySelector(".shortcut-working"), null, "waiting comes first");
  assert.equal(view.container.querySelectorAll(".shortcut-badge").length, 1, "only Workflows");
  await view.unmount();
  view = await render({ workflows: { waiting: 12 } });
  assert.equal(chat(view.container).querySelector(".shortcut-badge").textContent, "9+");
  await view.unmount();
  view = await render({ workflows: { working: true } });
  assert.equal(chat(view.container).getAttribute("aria-label"), "Workflows, working");
  assert.ok(chat(view.container).classList.contains("working"));
  assert.ok(chat(view.container).querySelector(".shortcut-working"));
  await view.unmount();
  view = await render(undefined);
  assert.equal(chat(view.container).getAttribute("aria-label"), null);
  assert.equal(view.container.querySelector(".shortcut-badge, .shortcut-working"), null);
  await view.unmount();
  assert.deepEqual(dom.errors, []);
});

// Home supplies workflow activity while the shell flags connection settings.
test("Home's workflow activity reaches the Workflows shortcut", async () => {
  const h = dom.React.createElement;
  const render = (working) =>
    dom.render(h(ShortcutLifeContext.Provider, { value: { workflows: { working } } },
      h(PinnedTools, { features: features("darwin"), pinned: ["workflows", "settings"], onNavigate() {}, alive: { settings: { waiting: 1 } } })));
  let view = await render(true);
  const [workflows, chat] = view.container.querySelectorAll(".shortcut-open");
  assert.equal(workflows.getAttribute("aria-label"), "Workflows, working");
  assert.ok(workflows.querySelector(".shortcut-working"));
  assert.equal(chat.getAttribute("aria-label"), "Settings, 1 waiting for you");
  await view.unmount();
  view = await render(false);
  assert.equal(view.container.querySelector(".shortcut-open").getAttribute("aria-label"), null);
  await view.unmount();
  assert.deepEqual(dom.errors, []);
});
