import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { startDom } from "./dom/harness.mjs";

// A new phone interface waits for a moment when the page isn't being used.
// A Home Screen web app coming back from the app switcher or the lock screen
// often sends none of pageshow, focus or visibilitychange (src/page-visible.ts
// is here for exactly that), so nothing had touched the page since before it
// was put away: it counted as untouched for hours and reloaded itself the
// instant the owner looked at it, which is also the moment the phone's
// network is coldest (Dec 7).
let dom, build;
before(async () => {
  dom = await startDom({ mobile: true });
  build = await dom.load("/src/build-reload.ts");
});
after(async () => {
  await dom?.close();
});

test("a page that comes back counts as used, even with no visibility or focus event", async () => {
  const loaded = Date.now();
  // Five idle minutes after the page was last used, it is free to reload.
  const later = loaded + build.IDLE_MS + 100;
  assert.equal(
    build.inUse(dom.document, later),
    false,
    "an untouched page in front may be reloaded",
  );
  await new Promise((resolve) => setTimeout(resolve, 250));
  // The phone comes back with the one event it does send here.
  dom.document.dispatchEvent(new dom.window.Event("resume"));
  assert.equal(
    build.inUse(dom.document, later),
    true,
    "coming back is using it: the new interface waits instead",
  );
});
