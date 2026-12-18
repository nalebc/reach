import test from "node:test";
import assert from "node:assert/strict";
import { startDom, settle } from "./dom/harness.mjs";

test("Home and approval polling resume when the browser silently becomes visible", async () => {
  const dom = await startDom({ mobile: true, routes: {} });
  const { usePageVisible } = await dom.load("/src/page-visible.ts");
  let hidden = false, active;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  function Host() {
    active = usePageVisible();
    return null;
  }
  const view = await dom.render(dom.React.createElement(Host));
  try {
    assert.equal(active, true);
    hidden = true;
    document.dispatchEvent(new dom.window.Event("visibilitychange"));
    await settle(60);
    assert.equal(active, false);
    hidden = false;
    await settle(2300);
    assert.equal(active, true);
  } finally {
    await view.unmount();
    await dom.close();
  }
});
