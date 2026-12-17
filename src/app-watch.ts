import { guestPeers, readPrivatePeers, peerFromDevice, type Device, type Peer } from "./api";
import { abortable } from "./abortable";
import { browserPeerEligible, existingBrowserNode } from "./browser-node";
import {
  activateFunnelTransport,
  bindPrivateRoute,
  funnelDeviceFetch,
} from "./device-transport";
import { setHomeOrigin } from "./home-origin";
import { ownOrigin, parseStartConfig, tailnetSuffix, type StartConfig } from "./start-flow";
import { offlineBootstrap } from "./offline-shell";
import {
  bindPrivatePeer, installPrivateRouting, installTailnet, nativeTailnetFetch,
  privatePeerWay, privateWay, tailnetFetch, usePrivateWay,
  type PrivateWay, type TailnetNode,
} from "./tailnet-transport";

export type PrivateHandoff = { mode: PrivateWay; peer: Peer; peers: Peer[]; device: Device };
type Current = { peer: Peer; device: Device };
export type FunnelRecovery = {
  fetch: typeof fetch;
  activate?(publicOrigin: string): void;
  bindPrivate?(privateOrigin: string, token: string): Promise<boolean>;
};
export type RecoveryOptions = {
  current(): Current | null;
  selected?(): Peer | undefined;
  handoff(change: PrivateHandoff): void;
  mode?(): PrivateWay;
  peers?(mode: PrivateWay): Peer[];
  nativeFetch?: typeof fetch;
  browser?(wake?: boolean): Promise<{ node: TailnetNode; fetch: typeof fetch } | null>;
  funnel?: FunnelRecovery;
};
let knownConfig: StartConfig | null = null;
export function rememberPrivateConfig(config: StartConfig) { knownConfig = config; }

const owner = (device: Device) => device?.access?.kind === "device" && Array.isArray(device.access.scopes) &&
  device.access.scopes.every(scope => typeof scope === "string") && device.access.scopes.includes("admin");
const scopes = (device: Device) => [...(device.access?.scopes || [])].sort().join("\n");
const sameOwner = (expected: Device, candidate: Device) =>
  owner(candidate) && candidate.id === expected.id && candidate.ownerGrant === expected.ownerGrant &&
  (!expected.computerId || candidate.computerId === expected.computerId) && scopes(candidate) === scopes(expected);
const peerKey = (peer?: Peer) => peer ? JSON.stringify([peer.id, peer.url, peer.token, peer.transport, peer.sessionId]) : "";
// Keep workspace keys stable while detecting grant or profile changes during a probe.
const selectionKey = (peer?: Peer) =>
  JSON.stringify([peerKey(peer), peer?.computerId, peer?.ownerGrant, peer?.browserIdentity]);
const privateOrigin = (peer: Peer) => {
  try {
    const url = new URL(peer.url);
    return url.protocol === "https:" && url.hostname.endsWith(".ts.net") &&
      !url.username && !url.password && !url.search && !url.hash && url.pathname === "/" ? url : null;
  } catch { return null; }
};

// Decisions are separate from timers so tests can move both private transports
// deterministically. Probes are reads; an action is never replayed here.
export function createPrivateRecovery(config: StartConfig, options: RecoveryOptions) {
  const direct = options.nativeFetch || nativeTailnetFetch;
  const peers = options.peers || readPrivatePeers;
  const mode = options.mode || privateWay;
  const lifetime = new AbortController();
  let running: Promise<void> | null = null;
  let awaiting = "";
  let generation = 0, wokenGeneration = -1, wakeRequested = false, nativeLost = false, again = false;
  const nativeRecovered = () => {
    if (nativeLost) generation++;
    nativeLost = false;
  };
  const availableBrowser = async (wake: boolean) => {
    try { return await options.browser?.(wake) || null; }
    catch {
      // Browser storage and a suspended runtime can both fail before a
      // probe starts. The signed gateway still has its own authorization.
      return null;
    }
  };
  const wakeBrowser = async () => {
    if (lifetime.signal.aborted || wokenGeneration === generation) return null;
    wokenGeneration = generation;
    return availableBrowser(true);
  };
  const browserForRecovery = async () => {
    if (wakeRequested && wokenGeneration !== generation) {
      wakeRequested = false;
      return wakeBrowser();
    }
    wakeRequested = false;
    // Ordinary polls must let an existing relay finish connecting. Real Go
    // wake closes all DERP connections; repeating it before every probe can
    // keep a slow but eligible private route offline indefinitely.
    const browser = await availableBrowser(false);
    // A bounded asset/startup attempt must release the check before another
    // attempt. The next check revalidates native availability first.
    if (!browser && wokenGeneration !== generation) wakeRequested = true;
    return browser;
  };
  const read = async (fetcher: typeof fetch, url: string, token?: string, timeoutMs = 1800) => {
    // Suspended transports can ignore cancellation even after headers arrive.
    // Release the shared check on timeout, including while reading the body.
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new DOMException("Probe timed out", "TimeoutError")), timeoutMs);
    const signal = AbortSignal.any([lifetime.signal, deadline.signal]);
    try {
      const response = await abortable(fetcher(url, {
        cache: "no-store", redirect: "error", credentials: "omit",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        signal,
      }), signal);
      if (!response.ok) throw Object.assign(Error("Private connection is unavailable."), { status: response.status });
      return await abortable(response.json(), signal);
    } finally {
      clearTimeout(timer);
    }
  };
  const nativeHealthy = async (origin: string) => {
    const health = await read(direct, origin + "/api/health", undefined, 900);
    return health?.product === "Reach" && health.transport !== "funnel";
  };
  const candidatesFor = (next: PrivateWay, hostname: string) => {
    const opposite = peers(next === "browser" ? "native" : "browser");
    return peers(next).filter(peer => peer.transport !== "funnel" && !!peer.token &&
      !opposite.some(other => other.token === peer.token) &&
      privateOrigin(peer)?.hostname === hostname && (!privatePeerWay(peer) || privatePeerWay(peer) === next ||
        (next === "native" && privatePeerWay(peer) === "funnel")));
  };
  const stillSaved = (next: PrivateWay, candidate: Peer) => {
    const host = privateOrigin(candidate)?.hostname;
    return !!host && candidatesFor(next, host).some(saved => peerKey(saved) === peerKey(candidate) &&
      saved.ownerGrant === candidate.ownerGrant && (next !== "browser" || saved.browserIdentity === candidate.browserIdentity));
  };
  function activate(next: PrivateWay, candidate: Peer, device: Device,
    browser: { node: TailnetNode; fetch: typeof fetch } | null, workspaceKey?: string) {
    const peer = { ...peerFromDevice(candidate, device), ...(workspaceKey ? { workspaceKey } : {}) };
    const storeWay: PrivateWay = next === "funnel" ? "native" : next;
    if (next === "funnel") options.funnel?.activate?.(peer.url);
    const destination = peers(storeWay).filter(saved => !peers(storeWay === "native" ? "browser" : "native")
      .some(other => other.token === saved.token));
    for (const saved of destination) bindPrivatePeer(saved, next);
    bindPrivatePeer(peer, next);
    if (browser) installTailnet(browser.node, tailnetSuffix(config.origin), next);
    usePrivateWay(next);
    if (next === "browser") document.documentElement.dataset.connection = "browser";
    else if (next === "funnel") document.documentElement.dataset.connection = "funnel";
    else {
      nativeRecovered();
      delete document.documentElement.dataset.connection;
      window.dispatchEvent(new Event("reach-tailscale-app-on"));
    }
    setHomeOrigin(peer.url);
    awaiting = peer.token;
    options.handoff({
      mode: next,
      peer,
      device,
      peers: destination.map(saved =>
        saved.token === candidate.token || saved.id === candidate.id ? peer : saved,
      ),
    });
  }
  async function restoreBrowserOwner() {
    // A fresh private page can have only a browser approval, or can have
    // started on Funnel while the phone's Tailscale VPN was still waking up.
    // Test each saved identity before mounting; credentials are never mixed.
    const initialMode = mode();
    if (awaiting || guestPeers()) return;
    const selected = options.selected?.();
    const selection = selectionKey(selected);
    if (selected && (selected.transport === "funnel" || privateOrigin(selected)?.hostname !== location.hostname)) return;
    // A Home Screen restore may already have chosen the browser node before
    // the first device read finishes. Only switch away for a verified pair.
    const browserBoot = initialMode === "browser";
    if (browserBoot && (!selected?.ownerGrant || !stillSaved("browser", selected))) return;
    const candidates = candidatesFor("browser", location.hostname).filter(candidate =>
      !selected || (candidate.id === selected.id && (!selected.computerId || candidate.computerId === selected.computerId)));
    const native = candidatesFor("native", location.hostname).filter(candidate =>
      !browserBoot || candidate.ownerGrant === selected?.ownerGrant).filter(candidate =>
      !selected || (candidate.id === selected.id && (!selected.computerId || candidate.computerId === selected.computerId)));
    if (!candidates.length && !native.length) return;
    const unchanged = () => !lifetime.signal.aborted && !guestPeers() && !options.current() && mode() === initialMode &&
      selectionKey(options.selected?.()) === selection;
    for (const saved of native) bindPrivatePeer(saved, initialMode === "funnel" ? "funnel" : "native");
    for (const candidate of native) {
      try {
        if (browserBoot) {
          if (!await nativeHealthy(candidate.url)) continue;
          if (!unchanged() || !stillSaved("native", candidate)) return;
        }
        // Any usable native grant wins, including a deliberately restricted
        // or guest grant. A saved owner alternate must not replace it.
        const device: Device = await read(
          direct,
          candidate.url + "/api/device",
          candidate.token,
          initialMode === "native" ? 1000 : 1800,
        );
        if (initialMode !== "native") {
          if (
            !device ||
            device.id !== candidate.id ||
            (browserBoot && (!owner(device) || device.ownerGrant !== selected?.ownerGrant)) ||
            (candidate.computerId && device.computerId !== candidate.computerId) ||
            !unchanged() || !stillSaved("native", candidate)
          )
            continue;
          activate("native", candidate, device, null);
        } else {
          nativeRecovered();
        }
        return;
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (status && ![401, 403, 404, 503].includes(status)) return;
        // On a fresh page the public start/closed door answers device 404,
        // just as a running owner's health probe does after native loss.
        // Only the saved browser's own approval below can restore access.
      }
    }
    if (!unchanged()) return;
    nativeLost = true;
    const browser = candidates.length ? await browserForRecovery() : null;
    if (!unchanged()) return;
    if (browser) {
      let repair = false;
      for (const candidate of candidates) {
        try {
          if ((await read(browser.fetch, candidate.url + "/api/health")).product !== "Reach") continue;
          if (!await browserPeerEligible(candidate)) continue;
          if (!unchanged() || !stillSaved("browser", candidate)) return;
          const device: Device = await read(browser.fetch, candidate.url + "/api/device", candidate.token);
          if (!owner(device) || device.id !== candidate.id ||
            (selected?.ownerGrant && selected.ownerGrant !== device.ownerGrant) ||
            (candidate.ownerGrant && candidate.ownerGrant !== device.ownerGrant) ||
            (candidate.computerId && device.computerId !== candidate.computerId)) continue;
          if (!await browserPeerEligible(candidate)) continue;
          if (!unchanged() || !stillSaved("browser", candidate)) return;
          activate("browser", candidate, device, browser);
          return;
        } catch (error) {
          const status = (error as { status?: number }).status;
          if (!status || status === 503) repair = true;
          // Only this saved browser's approved owner identity is eligible.
        }
      }
      if (repair && unchanged() && candidates.some(candidate => stillSaved("browser", candidate))) await wakeBrowser();
    }
    if (initialMode === "funnel" || !unchanged()) return;
    if (options.funnel && native.length) {
      const publicUrl = `https://${location.hostname}`;
      for (const candidate of native) {
        try {
          const device: Device = await read(options.funnel.fetch, publicUrl + "/api/device", candidate.token);
          if (!owner(device) || device.id !== candidate.id ||
            (selected?.ownerGrant && selected.ownerGrant !== device.ownerGrant) ||
            (candidate.ownerGrant && candidate.ownerGrant !== device.ownerGrant) ||
            (candidate.computerId && device.computerId !== candidate.computerId)) continue;
          if (!unchanged() || !stillSaved("native", candidate)) return;
          activate("funnel", { ...candidate, url: publicUrl }, device, null);
          return;
        } catch {
          /* Try the next saved candidate or standby browser node. */
        }
      }
    }
  }
  async function check() {
    if (lifetime.signal.aborted) return;
    const current = options.current();
    if (!current) return restoreBrowserOwner();
    if (!current || !owner(current.device) || current.peer.transport === "funnel" || !privateOrigin(current.peer)) return;
    if (awaiting && current.peer.token !== awaiting) return;
    awaiting = "";
    const from = mode();
    const selected = options.selected?.();
    const selection = selectionKey(selected);
    const unchanged = () => {
      const latest = options.current();
      return !lifetime.signal.aborted && latest && owner(latest.device) &&
        sameOwner(current.device, latest.device) && peerKey(latest.peer) === peerKey(current.peer) && mode() === from &&
        selectionKey(options.selected?.()) === selection;
    };
    const storeFrom: PrivateWay = from === "funnel" ? "native" : from;
    for (const peer of [...peers(storeFrom), current.peer]) bindPrivatePeer(peer, from);
    // The active private port can differ from the bookmarked one after
    // returning from Funnel. Snapshot the actual stored grant in both
    // directions so a later removal or replacement still cancels the probe.
    const host = privateOrigin(current.peer)!.hostname;
    const approval = from === "browser" ? undefined : candidatesFor("native", host).find(saved =>
      saved.id === current.peer.id && saved.token === current.peer.token &&
      saved.sessionId === current.peer.sessionId &&
      (!saved.computerId || saved.computerId === current.device.computerId) &&
      (!saved.ownerGrant || saved.ownerGrant === current.device.ownerGrant));
    if (from === "funnel") {
      const canUpgrade = () => !!approval && unchanged() && stillSaved("native", approval);
      const candidateOrigins = [...new Set([
        ...(config.home && new URL(config.home).hostname === host ? [config.home] : []),
        ...(new URL(config.origin).hostname === host ? [config.origin] : []),
        `https://${host}`,
      ])];
      for (const candidateOrigin of candidateOrigins) {
        if (!canUpgrade()) break;
        try {
          if (!await nativeHealthy(candidateOrigin)) continue;
        } catch {
          continue;
        }
        if (!canUpgrade()) return;
        let device: Device | null = null;
        try {
          device = await read(direct, candidateOrigin + "/api/device", current.peer.token, 1200);
        } catch (error) {
          const status = (error as { status?: number }).status;
          if ((status === 401 || status === 403) && options.funnel?.bindPrivate && canUpgrade()) {
            const bound = await options.funnel.bindPrivate(candidateOrigin, current.peer.token);
            if (bound && canUpgrade()) {
              try {
                device = await read(direct, candidateOrigin + "/api/device", current.peer.token, 1200);
              } catch {
                device = null;
              }
            }
          }
        }
        if (!device || !sameOwner(current.device, device)) continue;
        if (!canUpgrade()) return;
        activate("native", { ...current.peer, url: candidateOrigin }, device, null, current.peer.workspaceKey || peerKey(current.peer));
        return;
      }
    }
    if (from === "browser" && wakeRequested) await browserForRecovery();
    let nativeDenied = false;
    let checkingDevice = false;
    if (from === "native") {
      try {
        if (await nativeHealthy(current.peer.url)) {
          // A wake can put the same host on a route that answers health
          // but cannot authenticate this client. Recheck until recovered.
          if ((wakeRequested || nativeLost) && current.device.ownerGrant) {
            checkingDevice = true;
            wakeRequested = false;
            const device: Device = await read(direct, current.peer.url + "/api/device", current.peer.token, 1200);
            if (!sameOwner(current.device, device)) return;
          }
          nativeRecovered();
          return;
        }
      } catch (error) {
        const status = (error as { status?: number }).status;
        // Only a device rejection on a healthy route can trigger this
        // recovery. Never retry that credential over the public gateway.
        nativeDenied = checkingDevice && (status === 401 || status === 403);
        if (!nativeDenied && status && status !== 404 && status !== 503) return;
        // Without the OS route, this same address reaches the public start
        // page (or its closed door), which deliberately returns health 404.
        // That is availability loss, never approval: the other route
        // must still authenticate its own saved credential and matching scope.
      }
      nativeLost = true;
    }
    if (!unchanged()) return;
    const next: PrivateWay = from === "browser" ? "native" : "browser";
    const candidates = candidatesFor(next, privateOrigin(current.peer)!.hostname).filter(candidate =>
      candidate.id === current.peer.id && (!current.peer.computerId || candidate.computerId === current.peer.computerId));

    const browser = next === "browser" && candidates.length ? await browserForRecovery() : null;
    if (!unchanged()) return;
    const fetcher = browser?.fetch || direct;
    let repair = false;
    for (const candidate of candidates) {
      try {
        if (next === "browser" && !browser) break;
        if (next === "browser" && !await browserPeerEligible(candidate)) continue;
        if (!unchanged() || !stillSaved(next, candidate)) return;
        if (next === "native") {
          // Handoff can recreate the watcher and clear nativeLost. Even a
          // fresh watcher must verify health before trusting a device reply,
          // or a partial outage can trigger an endless handoff loop.
          if (!await nativeHealthy(candidate.url)) continue;
          if (!unchanged() || !stillSaved(next, candidate)) return;
        }
        const device: Device = await read(fetcher, candidate.url + "/api/device", candidate.token);
        if (!sameOwner(current.device, device)) continue;
        if (next === "browser" && !await browserPeerEligible(candidate)) continue;
        if (!unchanged() || !stillSaved(next, candidate)) return;
        // Keep the old tokens bound before changing the default route. Late
        // callbacks continue on their own device; no token is translated.
        activate(next, candidate, device, browser, current.peer.workspaceKey || peerKey(current.peer));
        return;
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (!status || status === 503) repair = true;
        // An unapproved/expired/other device never replaces a working path.
      }
    }
    if (next === "browser" && repair && unchanged() && candidates.some(candidate => stillSaved(next, candidate))) await wakeBrowser();
    if (!unchanged()) return;
    // A browser route can also drop while the app is offline. Never
    // present its token to the public gateway. Check the original approved
    // device key only after the browser stops answering.
    if (from === "browser" && candidates.length && options.funnel) {
      try {
        const relay = await browserForRecovery();
        if (relay && await browserPeerEligible(current.peer)) {
          const device: Device = await read(relay.fetch, current.peer.url + "/api/device", current.peer.token);
          if (sameOwner(current.device, device)) return;
        }
      } catch { /* A gateway still needs its own authorization. */ }
      if (!unchanged()) return;
    }
    if (nativeDenied) return;
    const gatewayPeer = from === "native" ? approval : from === "browser" ?
      candidates.find(peer => peer.id === current.peer.id && peer.token !== current.peer.token &&
        (!current.peer.computerId || peer.computerId === current.peer.computerId)) : undefined;
    if (gatewayPeer && options.funnel && stillSaved("native", gatewayPeer)) {
      const publicUrl = `https://${privateOrigin(current.peer)!.hostname}`;
      try {
        const device: Device = await read(options.funnel.fetch, publicUrl + "/api/device", gatewayPeer.token);
        if (sameOwner(current.device, device) && unchanged() && stillSaved("native", gatewayPeer)) {
          activate("funnel", { ...gatewayPeer, url: publicUrl }, device, null, current.peer.workspaceKey || peerKey(current.peer));
          return;
        }
      } catch {
        /* Retry after rechecking both private paths. */
      }
    }
  }
  const run = () => {
    if (lifetime.signal.aborted) return Promise.resolve();
    if (!running) running = check().finally(() => {
      running = null;
      if (again && !lifetime.signal.aborted) { again = false; void run().catch(() => {}); }
    });
    return running;
  };
  return {
    check: run,
    resume() {
      generation++;
      wakeRequested = true;
      if (running) again = true;
      return run();
    },
    stop() { again = false; lifetime.abort(); },
  };
}

export function watchForApp(config: StartConfig, every = 5000, options?: RecoveryOptions) {
  if (!options) return () => {};
  installPrivateRouting();
  const recovery = createPrivateRecovery(config, options);
  let resumePending = document.hidden;
  let lastCheck = Date.now();
  const check = () => {
    if (document.hidden) { resumePending = true; return; }
    const now = Date.now();
    // Standalone web views sometimes resume only their timers after unlock.
    const suspended = resumePending || now - lastCheck >= Math.max(8000, every + 3000);
    lastCheck = now;
    resumePending = false;
    void (suspended ? recovery.resume() : recovery.check()).catch(() => {});
  };
  const online = () => { resumePending = true; check(); };
  const hidden = () => { resumePending = true; };
  const timer = setInterval(check, every);
  document.addEventListener("freeze", hidden);
  document.addEventListener("resume", online);
  window.addEventListener("online", online);
  window.addEventListener("reach-owner-connections", check);
  window.addEventListener("pagehide", hidden);
  window.addEventListener("pageshow", check);
  window.addEventListener("focus", check);
  document.addEventListener("visibilitychange", check);
  check();
  return () => {
    clearInterval(timer);
    recovery.stop();
    document.removeEventListener("freeze", hidden);
    document.removeEventListener("resume", online);
    window.removeEventListener("online", online);
    window.removeEventListener("reach-owner-connections", check);
    window.removeEventListener("pagehide", hidden);
    window.removeEventListener("pageshow", check);
    window.removeEventListener("focus", check);
    document.removeEventListener("visibilitychange", check);
  };
}

// The private page fetches its fixed bootstrap metadata while its OS route is
// healthy. Restore a standby node only when this origin has a saved browser
// profile AND its own separately approved credential. Never start a login.
export function watchPrivateRecovery(options: Pick<RecoveryOptions, "current" | "selected" | "handoff">) {
  let stopped = false;
  let stop = () => {};
  // The owner SPA is also served at deep links; navigation keeps that path.
  // Invitation and agent pages retain their own transport/identity handling.
  if (!location.hostname.endsWith(".ts.net") || /^\/(?:guest|agent|agent-browser)(?:\/|$)/.test(location.pathname)) return stop;
  let configured = false, watching = false, retryAfter = false;
  let pending: Promise<void> | undefined;
  const clearBootstrap = () => {
    clearInterval(timer);
    window.removeEventListener("online", check);
    window.removeEventListener("pageshow", check);
    window.removeEventListener("focus", check);
    document.removeEventListener("visibilitychange", check);
  };
  // A suspended fetch or response body can ignore the browser's abort.
  // Neither may hold the bootstrap lock across subsequent wake events.
  const metadata = async (url: string, credentials: RequestCredentials, timeout: number) => {
    const signal = AbortSignal.timeout(timeout);
    try {
      const response = await abortable(nativeTailnetFetch(url, {
        cache: "no-store", redirect: "error", credentials, signal,
      }), signal);
      return response.ok ? await abortable(response.json(), signal) : null;
    } catch { return null; }
  };
  const bootstrap = async () => {
    // This fixed same-origin metadata may need the browser's existing asset
    // door cookie after native loss. It never carries a device credential.
    // When a Home Screen app was saved at the private port (:8443), same-origin
    // /reach-start.json cannot answer while Tailscale is off; fall back to the
    // public Funnel port (443) and, if needed, a minimal host config so signed
    // Funnel device recovery still runs immediately away from home.
    let value: unknown = (knownConfig?.tailnet ? knownConfig : null) || await offlineBootstrap();
    if (!value && !stopped) value = await metadata("/reach-start.json", "same-origin", 1500);
    if (!value && !stopped && location.port) {
      value = await metadata(`https://${location.hostname}/reach-start.json`, "omit", 2500);
    }
    let config = parseStartConfig(value);
    if (!config) {
      const candidatePeer = options.current()?.peer || options.selected?.();
      if (candidatePeer && privateOrigin(candidatePeer)?.hostname === location.hostname) {
        config = {
          product: "Reach",
          origin: `https://${location.hostname}`,
          home: candidatePeer.url,
          name: candidatePeer.name || "Computer",
          instance: "",
          tailnet: null,
        };
      }
    }
    if (stopped || !config || new URL(config.origin).hostname !== location.hostname) return;
    if (config.tailnet) {
      configured = true;
      clearBootstrap();
      rememberPrivateConfig(config);
    } else if (watching) return;
    // Native selection can run without browser assets, but a null manifest
    // must not latch metadata discovery off permanently. Upgrade that watcher
    // once actual fixed client files become available.
    watching = true;
    stop();
    const prepare = async (wake = false) => {
      const node = await existingBrowserNode(config, { wake });
      if (!node) return null;
      // A standby relay can have been frozen while the phone was away.
      // Restore its network before probing, without starting another node.
      return { node, fetch: ((input, init) => tailnetFetch(node, input, init)) as typeof fetch };
    };
    const publicOrigin = ownOrigin(config);
    stop = watchForApp(config, 5000, {
      ...options,
      browser: prepare,
      funnel: {
        fetch: (input, init) => funnelDeviceFetch(publicOrigin, input, init),
        activate: (originUrl) => activateFunnelTransport(originUrl, "funnel"),
        bindPrivate: bindPrivateRoute,
      },
    });
  };
  function check() {
    if (stopped || configured || document.hidden) return;
    if (pending) { retryAfter = true; return; }
    pending = bootstrap().catch(() => {}).finally(() => {
      pending = undefined;
      if (retryAfter) { retryAfter = false; check(); }
    });
  }
  const timer = setInterval(check, 5000);
  window.addEventListener("online", check);
  window.addEventListener("pageshow", check);
  window.addEventListener("focus", check);
  document.addEventListener("visibilitychange", check);
  check();
  return () => { stopped = true; clearBootstrap(); stop(); };
}
