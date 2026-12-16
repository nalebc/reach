// After Reach restarts with a new phone interface, an open page reloads itself
// so it isn't left on the old one, but only while nothing is being typed,
// answered or signed in, so nothing is lost, and only while it isn't being
// used: visible and left untouched for a few minutes. Background navigation
// can be suspended halfway through, even with a saved offline interface.
// It reloaded mid-read each time an agent saved a file,
// the chat back at its end (Oct 8). The Mac's live connection says
// which interface it serves (presence `changes.build`). Foreground checks also
// cover restored pages and browsers whose connection uses a different port.
import { reloadFromBase } from "./nav-history";
import { offlineShellEnabled, prepareInterfaceReload } from "./offline-shell";
import { interfaceDocument } from "./interface-document";
import { onAppResume } from "./page-visible";
let first: string | null = null;
let waiting = false;
let generation = 0;
let pageChecked = false;
let checkingPage = false;
let forceUpdateNow: (() => void) | null = null;
let proceedNow = false;
export type UpdateState =
  "checking" | "current" | "offline" | "waiting" | "reloading";
let updateState: UpdateState = "checking";
const listeners = new Set<() => void>();
export const getUpdateState = () => updateState;
export const subscribeUpdates = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
function setUpdateState(state: UpdateState) {
  if (state === updateState) return;
  updateState = state;
  for (const listener of listeners) listener();
}
export function freshInterfaceUrl(href: string, now = Date.now()) {
  const url = new URL(href);
  url.searchParams.set("reach-update", String(now));
  return url.href;
}
type UpdateOptions = {
  reload?: () => void;
  busy?: () => boolean;
  wait?: (f: () => void) => unknown;
  currentPage?: () => Promise<boolean | null>;
  prepare?: () => Promise<boolean>;
  away?: () => boolean;
  offlineCopy?: () => boolean;
  answers?: () => Promise<boolean>;
  immediate?: boolean;
};
// Whether Reach's offline copy serves this page (its service worker controls
// it): a reload with no network then opens the copy. The iPhone and Android
// apps' web view has none, and a reload there that found no network left a
// blank white page until the app was closed and opened again (Oct 26).
export const servedOffline = () =>
  offlineShellEnabled() && typeof navigator !== "undefined" && !!navigator.serviceWorker?.controller;
// The new interface answers right now: asked just before a reload that no
// offline copy would catch.
async function readPage(href: string, load: typeof fetch, timeoutMs: number) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>(resolve => {
    timer = setTimeout(() => { resolve(null); controller.abort(); }, timeoutMs);
  });
  const read = async () => {
    try {
      const response = await load(href, {
        cache: "no-store", credentials: "same-origin", signal: controller.signal,
      });
      if (!response.ok || response.headers.get("X-Reach-Cached-Shell")) return null;
      return await response.text();
    } catch { return null; }
  };
  try {
    // Abort is advisory for a suspended/custom transport. Our deadline must
    // settle the read itself, including its body, so future checks can run.
    return await Promise.race([read(), expired]);
  } finally { clearTimeout(timer); }
}
export async function pageAnswers(href = location.href, load: typeof fetch = fetch, timeoutMs = 10000) {
  const html = await readPage(freshInterfaceUrl(href), load, timeoutMs);
  return html !== null && interfaceDocument(html);
}
// The last touch, key, scroll or wheel on the page (its load counts).
let touched = Date.now();
export const IDLE_MS = 5 * 60 * 1000;
if (typeof window !== "undefined") {
  for (const type of ["pointerdown", "keydown", "wheel", "touchstart", "scroll"])
    window.addEventListener(type, () => (touched = Date.now()), { capture: true, passive: true });
  // Tapping the Home Screen icon does not send a pointer event to this page.
  // Time spent suspended must not make that first foreground moment idle.
  const resumed = () => { if (!document.hidden) touched = Date.now(); };
  window.addEventListener("pageshow", resumed);
  window.addEventListener("focus", resumed);
  document.addEventListener("visibilitychange", resumed);
  // A Home Screen web app often comes back from the app switcher or the lock
  // screen with none of those three (src/page-visible.ts), and nothing had
  // touched the page for hours by then: it reloaded in the owner's face the
  // moment they looked at it, which is also the moment the phone's network is
  // coldest. Coming back is using it.
  onAppResume(resumed);
}
// Someone is looking at it and used it lately.
export function inUse(doc: Document = document, now = Date.now()) {
  return !doc.hidden && now - touched < IDLE_MS;
}
function queueUpdate({
  // From this document's first entry (src/nav-history.ts): the new interface
  // replaces it and no entry of the old one is left for Back to reload.
  reload = () => reloadFromBase(() => location.replace(freshInterfaceUrl(location.href))),
  busy,
  wait = (f) => setTimeout(f, 5000),
  prepare = offlineShellEnabled() ? prepareInterfaceReload : undefined,
  away = () => document.hidden,
  offlineCopy = servedOffline,
  answers = () => pageAnswers(),
  immediate = false,
}: UpdateOptions) {
  if (immediate) proceedNow = true;
  if (waiting) {
    if (proceedNow && forceUpdateNow && !(busy ? busy() : busyHere())) forceUpdateNow();
    return;
  }
  waiting = true;
  const seen = generation;
  let done = false;
  let preparing = false, prepared = false, asking = false;
  const isBusy = () => (busy ? busy() : proceedNow ? busyHere() : busyHere() || inUse());
  // A worker and a saved-copy flag cannot keep a hidden document alive while
  // the phone suspends it. Keep the current page until it is visible and idle,
  // unless the user explicitly asked to update.
  const held = () => isBusy() || away();
  const apply = () => {
    done = true;
    proceedNow = false;
    forceUpdateNow = null;
    setUpdateState("reloading");
    reload();
  };
  forceUpdateNow = () => {
    if (seen !== generation || done) return;
    if (prepare && !prepared) {
      if (preparing) return;
      preparing = true;
      void prepare().catch(() => false).then(() => {
        preparing = false;
        if (seen !== generation || done) return;
        apply();
      });
      return;
    }
    apply();
  };
  const attempt = () => {
    if (seen !== generation || done) return;
    if (held()) {
      setUpdateState("waiting");
      wait(attempt);
    } else {
      if (prepare && !prepared) {
        if (preparing) return;
        preparing = true;
        void prepare().catch(() => false).then(ready => {
          preparing = false;
          if (seen !== generation || done) return;
          prepared = ready;
          if (ready) attempt();
          else { setUpdateState("waiting"); wait(attempt); }
        });
        return;
      }
      if (offlineCopy()) return apply();
      // No offline copy to open if the network went: only once the new page
      // has answered, and the page is still free and in front.
      if (asking) return;
      asking = true;
      void answers().catch(() => false).then(ok => {
        asking = false;
        if (seen !== generation || done) return;
        if (ok && !held()) apply();
        else { setUpdateState("waiting"); wait(attempt); }
      });
    }
  };
  attempt();
}
// Live screens and app windows open on this page: a reload mid-stream threw
// the phone back to the loading scene each time an agent edited the interface.
let streams = 0;
export function holdReload() {
  let held = true;
  streams++;
  return () => {
    if (held) {
      streams--;
      held = false;
      if (streams === 0 && proceedNow && forceUpdateNow && !busyHere()) {
        forceUpdateNow();
      }
    }
  };
}

export function busyHere(doc: Document = document) {
  if (streams > 0) return true;
  const active = doc.activeElement as HTMLElement | null;
  if (active && /^(TEXTAREA|INPUT|SELECT)$/.test(active.tagName)) return true;
  for (const el of doc.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
    "textarea, input",
  ))
    if (
      !["file", "hidden", "checkbox", "radio"].includes(el.type) &&
      el.value.trim()
    )
      return true;
  // A sign-in under way, a question half answered, a reset being confirmed.
  return !!doc.querySelector(
    ".sign-in[role=group], .as-prompt .chosen, .as-banner-actions > span",
  );
}

// A restored Home Screen page may first reconnect after the host has already
// changed builds. Its first presence packet is then the NEW build, not proof
// that the page loaded that build. Compare the page's hashed assets as well.
export async function currentPageMatches(
  doc: Document = document,
  load: typeof fetch = fetch,
  { timeoutMs = 10000 } = {},
) {
  const assets = (page: Document, selector: string) =>
    Array.from(page.querySelectorAll(selector))
      .map((el) => el.getAttribute("src") || el.getAttribute("href") || "")
      .filter((url) => url.startsWith("/assets/"))
      .sort();
  const scripts = 'script[type="module"][src], script[data-reach-recovery][src]';
  const styles = 'link[rel="stylesheet"][href]';
  const loaded = assets(doc, scripts);
  if (!loaded.length || !/^https?:$/.test(location.protocol)) return true;
  try {
    const html = await readPage(location.href, load, timeoutMs);
    if (html === null) return null;
    const page = new DOMParser().parseFromString(html, "text/html");
    const fresh = assets(page, scripts);
    if (!fresh.length) return null;
    // Vite adds stylesheets for lazy views after loading. Extra loaded styles
    // are expected, especially when the public start page boots the workspace.
    const loadedStyles = new Set(assets(doc, styles));
    return (
      fresh.join("\n") === loaded.join("\n") &&
      assets(page, styles).every((url) => loadedStyles.has(url))
    );
  } catch {
    return null; // an offline page keeps working; presence will retry later
  }
}

export function checkForUpdates(options: UpdateOptions = {}, force = true) {
  if (options.immediate) {
    proceedNow = true;
    if (waiting && forceUpdateNow && !(options.busy ? options.busy() : busyHere())) {
      forceUpdateNow();
      return;
    }
  }
  if (checkingPage || waiting || (!force && pageChecked)) return;
  checkingPage = true;
  setUpdateState("checking");
  const seen = generation;
  void (options.currentPage || (() => currentPageMatches()))()
    .then((matches) => {
      if (seen !== generation) return;
      checkingPage = false;
      if (matches === null) {
        proceedNow = false;
        setUpdateState("offline");
        return;
      }
      pageChecked = true;
      if (waiting) {
        if (proceedNow && forceUpdateNow && !(options.busy ? options.busy() : busyHere()))
          forceUpdateNow();
        return;
      }
      if (matches) {
        proceedNow = false;
        setUpdateState("current");
      } else queueUpdate(options);
    })
    .catch(() => {
      if (seen !== generation) return;
      checkingPage = false;
      proceedNow = false;
      setUpdateState("offline");
    });
}

export function watchInterfaceUpdates({
  doc = document,
  win = window,
  check = () => checkForUpdates(),
  every = (f: () => void) => setInterval(f, 60000),
  clear = (timer: ReturnType<typeof setInterval>) => clearInterval(timer),
} = {}) {
  const wake = () => {
    if (!doc.hidden) check();
  };
  wake();
  win.addEventListener("pageshow", wake);
  win.addEventListener("focus", wake);
  win.addEventListener("online", wake);
  doc.addEventListener("visibilitychange", wake);
  const timer = every(wake);
  return () => {
    clear(timer);
    win.removeEventListener("pageshow", wake);
    win.removeEventListener("focus", wake);
    win.removeEventListener("online", wake);
    doc.removeEventListener("visibilitychange", wake);
  };
}

export function noteBuild(build: unknown, options: UpdateOptions = {}) {
  if (typeof build !== "string" || !build) return;
  if (first === null) {
    first = build;
  }
  if (build !== first && !waiting) {
    queueUpdate(options);
    return;
  }
  checkForUpdates(options, false);
}

export function installUpdateNow(options: UpdateOptions = {}) {
  proceedNow = true;
  if (forceUpdateNow) forceUpdateNow();
  else checkForUpdates({ ...options, immediate: true }, true);
}

// Tests start each case afresh.
export function forgetBuild() {
  first = null;
  waiting = false;
  forceUpdateNow = null;
  proceedNow = false;
  generation++;
  pageChecked = false;
  checkingPage = false;
  setUpdateState("checking");
}
