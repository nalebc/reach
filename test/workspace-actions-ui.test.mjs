import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { startDom, settle, replaceText, press } from "./dom/harness.mjs";

let dom, render;
before(async () => {
  dom = await startDom({ mobile: true });
  dom.window.HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  dom.window.HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  render = (Component, props) =>
    dom.render(dom.React.createElement(Component, props));
});
after(async () => dom?.close());

test("Search respects the current grant, filters recent work and opens a result with Enter", async () => {
  const { default: Search } = await dom.load("/src/WorkspaceSearch.tsx");
  const calls = [];
  const view = await render(Search, {
    page: "overview",
    features: { files: true, owner: false },
    navigate: (id) => calls.push(id),
    switchComputer() {},
    items: [
      {
        kind: "sessions",
        id: "test",
        title: "Private chat",
        detail: "Running",
        open() {},
      },
    ],
  });
  await press(dom.document.body, "k", { metaKey: true });
  const dialog = await dom.waitFor(() =>
    dom.document.querySelector(".reach-search"),
  );
  assert.doesNotMatch(
    dialog.textContent,
    /Private chat|Open terminal|Agents & people|Open chat/,
  );
  const field = dialog.querySelector("input");
  await replaceText(field, "file");
  await press(field, "Enter");
  assert.deepEqual(calls, ["files"]);
  assert.equal(dom.document.querySelector(".reach-search"), null);
  await view.unmount();
});

test("Continue working shows the first item per tool and opens the exact item", async () => {
  const { ContinueWork } = await dom.load("/src/WorkspaceSearch.tsx");
  const calls = [];
  const items = ["terminal", "terminal", "files", "sessions"].map(
    (kind, id) => ({
      kind,
      id: String(id),
      title: "Item " + id,
      detail: kind,
      open: () => calls.push(id),
    }),
  );
  const view = await render(ContinueWork, { items });
  const buttons = view.container.querySelectorAll("button");
  assert.equal(buttons.length, 3);
  for (const button of buttons) button.click();
  assert.deepEqual(calls, [0, 2, 3]);
  await view.unmount();
});

test("A command pin is a draft and never sends a newline or runs on selection", async () => {
  const { default: Actions } = await dom.load("/src/TerminalActions.tsx");
  const calls = [];
  const view = await render(Actions, {
    connected: true,
    title: "Shell",
    focus: false,
    insert(text) {
      calls.push(text);
      return true;
    },
    interrupt() {
      calls.push("interrupt");
    },
    recall() {
      calls.push("recall");
    },
    onFocus() {},
  });
  const click = async (text) => {
    const button = [...view.container.querySelectorAll("button")].find(
      (b) => b.textContent === text,
    );
    assert.ok(button);
    button.click();
    await settle();
  };
  await click("Commands");
  await replaceText(view.container.querySelector("input"), "pwd");
  await click("Pin");
  view.container.querySelector('[aria-label="Close panel"]').click();
  await settle();
  await click("pwd");
  assert.deepEqual(calls, []);
  await click("Insert");
  assert.deepEqual(calls, ["pwd"]);
  await click("Interrupt");
  await click("Recall");
  assert.deepEqual(calls, ["pwd", "interrupt", "recall"]);
  await view.unmount();
});

test("Screen pins are capped, removable and restored by action ID on both platforms", async () => {
  const { ControlPreferences } = await dom.load("/src/ControlPreferences.tsx");
  localStorage.removeItem("reach.screen.pins");
  let view = await render(ControlPreferences, { platform: "darwin" });
  const buttons = view.container.querySelectorAll(".pin-editor button");
  for (const button of [...buttons].slice(0, 3)) {
    button.click();
    await settle();
  }
  assert.equal(buttons[3].disabled, true);
  buttons[0].click();
  await settle();
  assert.equal(buttons[3].disabled, false);
  await view.unmount();
  view = await render(ControlPreferences, { platform: "win32" });
  assert.equal(
    view.container.querySelectorAll('[aria-pressed="true"]').length,
    2,
  );
  await view.unmount();
  localStorage.removeItem("reach.screen.pins");
  assert.deepEqual(dom.errors, []);
});
