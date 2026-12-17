import { createRef } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import DesktopSurface from "../../src/DesktopSurface";
import { watchPageRecovery } from "../../src/page-recovery";
import { createPrivateRecovery } from "../../src/app-watch";
import { browserApprovalIdentity } from "../../src/browser-node";
import { ensureDeviceKey } from "../../src/device-transport";
import { browserOwnerKeys } from "../../src/owner-connection";

async function exercise() {
  const start = location.href;
  const origin = "https://mac.tail.ts.net";
  const device = { id: "mac", computerId: "fixture", name: "Computer", platform: "darwin",
    ownerGrant: "fixture", access: { kind: "device", scopes: ["admin", "files"] } };
  const saved = { native: [{ ...device, url: origin, token: "APP" }], browser: [{ ...device, url: origin, token: "WEB" }] };
  const profile = { _machinekey: "privkey:" + "1".repeat(64), "_current-profile": "profile",
    _profiles: { sample: { Key: "profile", NodeID: "sample" } },
    profile: { Config: { PrivateNodeKey: "privkey:" + "2".repeat(64), NodeID: "sample" } } };
  for (const [key, value] of Object.entries(profile)) {
    const bytes = new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
    localStorage.setItem("reach.tailnet:" + key, Array.from(bytes, b => b.toString(16).padStart(2, "0")).join(""));
  }
  // Exercise an interrupted storage open in WebKit, then use real
  // IndexedDB and WebCrypto to verify that the same page can recover.
  // Target the factory prototype across async operations, and prove that
  // both opens actually reached the simulated failure before testing recovery.
  const open = IDBFactory.prototype.open;
  const blocked = new Set<string>();
  IDBFactory.prototype.open = name => {
    blocked.add(name);
    throw new DOMException("Suspended", "InvalidStateError");
  };
  try {
    if ((await ensureDeviceKey()).persistent) throw Error("volatile key registered");
    const failed = await browserOwnerKeys.pair("fixture").then(() => false, () => true);
    if (!failed) throw Error("blocked storage unexpectedly available");
    if (!blocked.has("reach-device-keys") || !blocked.has("reach-owner-connection"))
      throw Error("missed storage interruption");
  } finally { IDBFactory.prototype.open = open; }
  if (!(await ensureDeviceKey(true)).persistent) throw Error("device storage did not recover");
  const pair = await browserOwnerKeys.pair("fixture");
  const again = await browserOwnerKeys.pair("fixture");
  const data = new TextEncoder().encode("fixture");
  const algorithm = { name: "ECDSA", hash: "SHA-256" };
  const signature = await crypto.subtle.sign(algorithm, pair.privateKey, data);
  if (!await crypto.subtle.verify(algorithm, again.publicKey, signature, data)) throw Error("key persistence");
  Object.assign(saved.browser[0], { browserIdentity: await browserApprovalIdentity()!.binding() });
  let native = false, healthDown = false, denied = false, current = { peer: saved.native[0], device };
  const paths: string[] = [];
  const route = (token: string) => async (input, init) => {
    if (token === "APP" && !native) throw TypeError("offline");
    if (String(input).endsWith("/api/health")) {
      if (token === "APP" && healthDown) return Response.json({}, { status: 503 });
      return Response.json({ product: "Reach" });
    }
    if (new Headers(init.headers).get("Authorization") !== "Bearer " + token) throw Error("credential mismatch");
    if (token === "APP" && denied) return Response.json({}, { status: 401 });
    return Response.json(device);
  };
  const recovery = createPrivateRecovery({ product: "Reach", name: "Computer", origin, instance: "test", tailnet: null }, {
    current: () => current, peers: mode => saved[mode], nativeFetch: route("APP"),
    browser: async () => ({ node: { wake() {} }, fetch: route("WEB") }),
    handoff: change => { paths.push(change.mode); current = change; },
  });
  await Promise.all([recovery.check(), recovery.check()]);
  native = true;
  healthDown = true;
  await recovery.resume();
  if (paths.join() !== "browser") throw Error("returned to a stalled native route");
  healthDown = false;
  await recovery.resume();
  // Health still succeeds on wake, but the native identity is rejected.
  denied = true;
  await recovery.resume();
  denied = false;
  await recovery.check();
  recovery.stop();
  const root = createRoot(document.getElementById("root")!);
  const canvas = createRef<HTMLCanvasElement>();
  const actions: string[] = [];
  const render = (stale: boolean) => flushSync(() => root.render(<DesktopSurface canvas={canvas} width={300} height={200}
    canControl ready connecting={false} stale={stale} drag={false} mode="direct" clickMode="left" resetKey="sample"
    send={async a => { actions.push(a.type); return {}; }} onInteraction={() => {}} onFeedback={() => {}}
    onDragEnd={() => {}} onTextTarget={() => {}} initialCursor={null} />));
  render(false);
  const stage = document.querySelector<HTMLElement>(".remote-stage")!;
  stage.style.cssText = "width:300px;height:200px;position:relative";
  canvas.current!.width = 300;
  canvas.current!.height = 200;
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  await wait(300);
  const finger = (type: string) => stage.dispatchEvent(new PointerEvent(type, {
    pointerId: 1, pointerType: "touch", clientX: 140, clientY: 90, bubbles: true, cancelable: true,
  }));
  finger("pointerdown");
  render(true);
  await wait(500);
  finger("pointerup");
  render(false);
  finger("pointerdown");
  finger("pointerup");
  await wait(100);
  root.unmount();
  // WebKit hit testing is real. Model an interrupted navigation without
  // replacing the fixture or relying on a physical phone lock.
  let tick!: () => void;
  let requested!: () => void;
  const opening = new Promise<void>(resolve => { requested = resolve; });
  const dispose = watchPageRecovery({
    every(check) { tick = check; return 0; }, clear() {},
    answers: async () => true, reopen: requested,
  });
  try {
    tick();
    if (!document.querySelector("[data-reach-page-recovery]"))
      throw Error("No cover: " + document.visibilityState + " " + Array.from(document.body.children, e => e.tagName).join(","));
    await Promise.race([opening, wait(2000).then(() => { throw Error("No reopen request"); })]);
    const button = document.createElement("button");
    button.textContent = "Home";
    button.style.cssText = "position:fixed;top:100px;left:100px";
    document.getElementById("root")!.append(button);
    const hit = () => {
      const box = button.getBoundingClientRect();
      return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    };
    if (hit() === button) throw Error("missing recovery overlay");
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    if (hit() !== button) throw Error("restored navigation blocked");
  } finally { dispose(); }
  return { paths, clicks: actions.filter(a => a === "click").length, held: actions.filter(a => a === "down").length, sameOrigin: start === location.href };
}
exercise().catch(error => ({ error: error.name, detail: error.message.slice(0, 100) }))
  .then(value => fetch("/result", { method: "POST", body: JSON.stringify(value) }));
