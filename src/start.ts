// The public start page: what the internet gets at your computer's address.
// With the Tailscale app on, the phone is on the tailnet and gets Reach itself
// at that same address, so it never sees this page (older Reach: it is sent to
// the private address). Without the app, sign in to Tailscale right here in
// the browser and run Reach through the page's own tailnet node.
import "./abort-polyfill";
import { abortable } from "./abortable";
import "./storage-fallback";
import "./reconnect-url";
// Keeps the browser's install prompt from page load: the app comes later here.
import "./home-screen";
import { browserState as storeFor, createBrowserNode, existingBrowserNode, rememberOwnerBrowserSignIn } from "./browser-node";
import { keepReconnectPage, offlineBootstrap } from "./offline-shell";
import { resumeOwnerConnection } from "./owner-connection";
import { createPrivateRecovery, rememberPrivateConfig } from "./app-watch";
import { openReach } from "./app-boot";
import { guestConnection } from "./guest-connection";
import { observeGuestNetwork } from "./guest-network";
import {
  FACE_DEVICE,
  faceDevice,
  forgetIfFresh,
  forgetSaved,
  saveTicket,
  startFresh,
} from "./face-start";
import { setHomeOrigin } from "./home-origin";
import {
  faceIdError,
  faceIdReady,
  signWithFaceId,
  type FaceOptions,
} from "./passkeys";
import {
  activateFunnelTransport,
  capturePairingUrl,
  funnelProbe,
  type FunnelProbe,
  probePrivateOrigin,
} from "./device-transport";
import { bindPrivatePeer, installPrivateRouting, installTailnet, tailnetFetch, usePrivateWay, type TailnetNode } from "./tailnet-transport";
import { watchNativeStart } from "./start-native";
import { compactPeers, readPrivatePeers } from "./api";
import { connectionLoading } from "./connection-loading";
import reachMascot from "./assets/reach-mascot.svg";
import {
  appLink,
  browserHostname,
  guestHash,
  guestStartConnected,
  homeReachable,
  ownOrigin,
  parseGuestLink,
  parseStartConfig,
  probeDirect,
  resumeGuestStart,
  tailnetSuffix,
  type GuestLink,
  type StartConfig,
} from "./start-flow";
import "./type.css";
import "./start.css";

// Prepare navigation recovery even while the private connection is starting.
void keepReconnectPage();
const view = document.getElementById("start")!;
const USED = "reach.tailnet.used";
let workspaceStarted = false;
let browserBooting = false;
let browserNode: TailnetNode | null = null;
const startupStops = new Set<() => void>();
const startupConnection = new AbortController();
startupStops.add(() => startupConnection.abort());
function stopStartup() {
  for (const stop of startupStops) stop();
  startupStops.clear();
}
const hideStartup = (event: PageTransitionEvent) => { if (!event.persisted) stopStartup(); };
window.addEventListener("pagehide", hideStartup);
function claimWorkspace() {
  if (workspaceStarted) return false;
  workspaceStarted = true;
  stopStartup();
  window.removeEventListener("pagehide", hideStartup);
  return true;
}

function render(parts: {
  title: string;
  detail?: string;
  busy?: boolean;
  status?: string;
  action?: {
    label: string;
    href?: string;
    onClick?: () => void;
    busy?: boolean;
  };
  secondary?: { label: string; onClick: () => void };
  hint?: boolean;
  // Where you are, signing in without the app: "Step 1 of 2 · Join your network".
  step?: string;
  diagnostics?: string;
}) {
  if (workspaceStarted) return;
  const diagnosticsOpen =
    !!view.querySelector<HTMLDetailsElement>(".start-diagnostics")?.open;
  view.replaceChildren();
  const card = document.createElement("section");
  card.className = "start-card";
  card.dataset.busy = String(!!parts.busy || !!parts.action?.busy);
  card.setAttribute("aria-labelledby", "start-title");
  const mark = document.createElement("div");
  mark.className = "start-mark connection-loading-mark";
  mark.setAttribute("aria-hidden", "true");
  const mascot = document.createElement("img");
  mascot.src = reachMascot;
  mascot.alt = "";
  mascot.width = 84;
  mascot.height = 84;
  mark.append(mascot);
  const title = document.createElement("h1");
  title.id = "start-title";
  title.textContent = parts.title;
  card.append(mark);
  if (parts.step) {
    const step = document.createElement("p");
    step.className = "start-step";
    step.textContent = parts.step;
    card.append(step);
  }
  card.append(title);
  if (parts.detail) {
    const p = document.createElement("p");
    p.textContent = parts.detail;
    card.append(p);
  }
  if (parts.status) {
    const status = document.createElement("p");
    status.className = "start-status";
    const dot = document.createElement("span");
    dot.className = "connection-loading-dot";
    dot.setAttribute("aria-hidden", "true");
    status.append(dot, parts.status);
    card.append(status);
  }
  if (parts.action) {
    const a = parts.action;
    const el = document.createElement(a.href ? "a" : "button");
    el.className = "start-action";
    el.textContent = a.label;
    if (a.href) {
      (el as HTMLAnchorElement).href = a.href;
      (el as HTMLAnchorElement).target = "_blank";
      (el as HTMLAnchorElement).rel = "noopener noreferrer";
    }
    if (a.busy) {
      el.setAttribute("aria-busy", "true");
      if (!a.href) (el as HTMLButtonElement).disabled = true;
    }
    if (a.onClick) el.addEventListener("click", a.onClick);
    card.append(el);
  }
  if (parts.secondary) {
    const b = document.createElement("button");
    b.className = "start-secondary";
    b.textContent = parts.secondary.label;
    b.addEventListener("click", parts.secondary.onClick);
    card.append(b);
  }
  if (parts.diagnostics) {
    const details = document.createElement("details");
    details.className = "start-diagnostics";
    details.open = diagnosticsOpen;
    const summary = document.createElement("summary");
    summary.textContent = "Connection details";
    const pre = document.createElement("pre");
    pre.textContent = parts.diagnostics;
    const copy = document.createElement("button");
    copy.className = "start-secondary";
    copy.textContent = "Copy details";
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(pre.textContent || "");
        copy.textContent = "Copied";
      } catch {
        copy.textContent = "Select and copy the details above";
      }
    });
    details.append(summary, pre, copy);
    card.append(details);
  }
  if (parts.hint) {
    // The app connects device to device; the browser goes through a relay.
    const hint = document.createElement("p");
    hint.className = "start-hint";
    const link = document.createElement("a");
    link.href = appLink(navigator.userAgent);
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "Get the Tailscale app";
    hint.append(
      link,
      " for a faster connection. Reach switches automatically after owner setup.",
    );
    card.append(hint);
  }
  view.append(card);
}

async function loadConfig(): Promise<StartConfig | null> {
  // The cached startup page belongs to a complete public-code generation.
  // No cached approval is implied; private identities still authenticate.
  const saved = await offlineBootstrap();
  return saved || fetchConfig();
}

async function fetchConfig(timeout = 15000): Promise<StartConfig | null> {
  try {
    const signal = AbortSignal.any([startupConnection.signal, AbortSignal.timeout(timeout)]);
    const response = await abortable(fetch("/reach-start.json", {
      cache: "no-store",
      redirect: "error",
      credentials: "omit",
      signal,
    }), signal);
    return response.ok ? parseStartConfig(await abortable(response.json(), signal)) : null;
  } catch {
    return null;
  }
}

// Joining with the one-time key a Face ID sign-in gave this browser.
type FaceJoin = { key: string; hostname: string };

async function startNode(config: StartConfig, wasm: Promise<Response>, guest: GuestLink | null, face?: FaceJoin) {
  return createBrowserNode(config, {
    wasm,
    // A stalled loader or WebAssembly compilation must yield a retry
    // even if the phone never gets an eligible native connection.
    signal: AbortSignal.any([startupConnection.signal, AbortSignal.timeout(90000)]),
    guest: !!guest,
    hostname: face?.hostname || guest?.hostname || browserHostname(navigator.userAgent),
    authKey: face?.key || guest?.key || undefined,
    beforeStart: () => !workspaceStarted,
    stopped: () => render({ title: "Connection stopped", action: { label: "Reconnect", onClick: () => location.reload() } }),
  });
}

async function boot(
  config: StartConfig,
  node: TailnetNode,
  guest: GuestLink | null,
) {
  if (workspaceStarted || browserBooting) return;
  browserBooting = true;
  try {
    if (!guest) {
      const signal = AbortSignal.any([startupConnection.signal, AbortSignal.timeout(30000)]);
      await abortable(resumeOwnerConnection(config, node, signal), signal);
    }
  } catch (error) {
    if (!workspaceStarted) render({ title: "Your connection needs attention", detail: (error as Error).message,
      action: { label: "Try again", onClick: () => { void boot(config, node, guest); } } });
    return;
  } finally { browserBooting = false; }
  if (!claimWorkspace()) return;
  rememberPrivateConfig(config);
  installTailnet(node, tailnetSuffix(config.origin));
  // A device that joined with Face ID may only use Reach's private port.
  setHomeOrigin(
    guest?.invites[0]?.origin ||
      (faceDevice() ? config.origin : ownOrigin(config)),
  );
  document.documentElement.dataset.connection = "browser";
  await openReach(() => import("./main"), view);
}

async function browserMode(
  config: StartConfig,
  wasm: Promise<Response> | null,
  guest: GuestLink | null = null,
  {
    face,
    faceOk = false,
  }: {
    // Joining now with a Face ID sign-in's key.
    face?: FaceJoin;
    // Face ID sign-in is there to fall back on: a device of this browser that
    // needs a Tailscale login again signs in with Face ID instead.
    faceOk?: boolean;
  } = {},
) {
  if (workspaceStarted) return;
  if (!config.tailnet) {
    render({
      title: `Connect to ${config.name}`,
      detail:
        "Install the Tailscale app on this phone, sign in with the same account as your computer, then open this link again.",
      action: { label: "Get Tailscale", href: appLink(navigator.userAgent) },
    });
    return;
  }
  // Signing in without the app takes two steps: join the network (Tailscale),
  // then connect to Reach (Face ID or the code). Guests skip both, and so
  // does Face ID sign-in (one step: Face ID).
  const JOIN = guest || face ? undefined : "Step 1 of 2 · Join your network";
  render({
    ...connectionLoading(),
    busy: true,
    hint: !guest,
    step: JOIN,
  });
  let node: TailnetNode;
  const guestJoin = guest
    ? guestConnection({
        show: ({ title, detail, retry, diagnostics }) =>
          render({
            title,
            detail,
            diagnostics,
            ...(retry
              ? {
                  action: {
                    label: "Retry connection",
                    onClick: () => location.reload(),
                  },
                }
              : {}),
          }),
        ready: () => {
          stopNetworkObservation();
          guestStartConnected(sessionStorage);
          checks = 0;
          running();
        },
      })
    : null;
  const stopNetworkObservation = guestJoin
    ? observeGuestNetwork(globalThis, (step) => guestJoin.network(step))
    : () => {};
  try {
    node = await startNode(
      config,
      wasm || fetch(`/tailnet/${config.tailnet.wasm}`, { signal: startupConnection.signal }),
      guest,
      face,
    );
  } catch {
    stopNetworkObservation();
    render({
      title: "This browser couldn’t start the secure connection",
      detail: "Try again, or use the Tailscale app.",
      action: { label: "Try again", onClick: () => location.reload() },
      hint: !guest,
    });
    return;
  }
  if (workspaceStarted) {
    // Native readiness can win after construction but before this await
    // resumes. Do not start/enroll the abandoned node or publish an unstarted
    // identity as standby. A browser node already started below is retained.
    stopNetworkObservation();
    return;
  }
  browserNode = node;
  try {
    if (!guest) localStorage.setItem(USED, "1");
  } catch {}
  let hiddenAt = 0;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) hiddenAt = Date.now();
    else if (hiddenAt && Date.now() - hiddenAt > 3000) node.wake();
  });
  let authURL = "",
    asked = false,
    checks = 0;
  const signIn = () =>
    render({
      step: JOIN,
      title: "Sign in with Tailscale",
      detail: "Puts this browser on your private network. Nothing to install.",
      action: authURL
        ? { label: "Sign in with Tailscale", href: authURL }
        : { label: "Preparing sign-in…", busy: true },
      hint: true,
    });
  // Where this browser must get to: your computer, or the invited ones.
  const targets = guest
    ? guest.invites.map((x) => x.origin)
    : [ownOrigin(config)];
  let peerTimer: ReturnType<typeof setTimeout> | undefined;
  startupStops.add(() => clearTimeout(peerTimer));
  const running = () => {
    clearTimeout(peerTimer);
    if (workspaceStarted) return;
    const states = targets.map((t) => homeReachable(node.status(), t));
    const reach = states.includes("ok")
      ? "ok"
      : states.includes("offline")
        ? "offline"
        : "missing";
    if (reach === "ok") {
      void boot(config, node, guest);
      return;
    }
    // The peer list can trail the "Running" state by a moment.
    if (reach === "missing" && checks++ < 6) {
      peerTimer = setTimeout(running, 500);
      return;
    }
    const login = node.status().self.login;
    if (guest) {
      render(
        reach === "offline"
          ? {
              title: "The computer is offline",
              detail: "Try again when it's on.",
              action: { label: "Try again", onClick: () => location.reload() },
            }
          : {
              title: "You're in, but the computer isn't reachable yet",
              detail:
                "Ask the person who invited you to finish setting up invite links (reach setup invites on their computer).",
              action: { label: "Try again", onClick: () => location.reload() },
            },
      );
      return;
    }
    render(
      reach === "offline"
        ? {
            title: `${config.name} is offline`,
            detail: "Make sure Reach is running on it, then try again.",
            action: { label: "Try again", onClick: () => location.reload() },
          }
        : face || faceDevice()
          ? {
              title: `${config.name} isn’t reachable from this browser yet`,
              detail:
                "Try again in a moment. If it keeps happening, run reach setup invites on your computer.",
              action: { label: "Try again", onClick: () => location.reload() },
            }
          : {
              title: `This account can’t reach ${config.name}`,
              detail: `Signed in as ${login || "another account"}. Sign in with the Tailscale account your computer uses.`,
              action: {
                label: "Use another account",
                onClick: () => {
                  asked = false;
                  authURL = "";
                  node.logout();
                },
              },
            },
    );
  };
  // Network startup can briefly report NeedsLogin while registering a valid
  // key. Only a real key rejection may say the key was not accepted.
  let keyTimer: ReturnType<typeof setTimeout> | undefined;
  startupStops.add(() => clearTimeout(keyTimer));
  // The same for a Face ID sign-in's key (it lasts ten minutes).
  const faceFailed = () =>
    render({
      title: "Face ID sign-in didn't finish",
      detail: "Try again.",
      action: { label: "Try again", onClick: startFresh },
    });
  node.start({
    state: (state) => {
      if (workspaceStarted) return;
      if (guestJoin) {
        guestJoin.state(state);
        return;
      }
      if (state === "NeedsLogin") {
        if (face) {
          keyTimer ||= setTimeout(faceFailed, 8000);
          return;
        }
        // This browser's device needs a Tailscale login again (its access
        // here ended and it was removed, or it expired): Face ID instead.
        if (faceOk) {
          startFresh();
          return;
        }
        if (!asked) {
          asked = true;
          // From now on a device of your Tailscale account, not a Face ID one.
          try {
            localStorage.removeItem(FACE_DEVICE);
          } catch {}
          node.login();
        }
        signIn();
      } else if (state === "NeedsMachineAuth")
        render({
          step: JOIN,
          title: "Waiting for approval",
          detail:
            "Your Tailscale admin needs to approve this browser in the Tailscale admin console.",
        });
      else if (state === "Running") {
        clearTimeout(keyTimer);
        checks = 0;
        running();
      } else if (state === "Starting")
        render({
          ...connectionLoading(),
          busy: true,
          hint: true,
          step: JOIN,
        });
    },
    authURL: (url) => {
      if (!guest) rememberOwnerBrowserSignIn(node, url);
      if (workspaceStarted) return;
      if (guestJoin) {
        guestJoin.error("key");
        return;
      }
      authURL = url;
      signIn();
    },
    error: (kind) => { if (!workspaceStarted) guestJoin?.error(kind); },
  });
}

// Face ID sign-in: no Tailscale login. Your computer checks the passkey and
// gives this browser a one-time key to join your tailnet as a limited device;
// Reach's Connect then uses its one-time ticket (src/ConnectForm.tsx).
async function faceMode(config: StartConfig, wasm: Promise<Response>) {
  void wasm.catch(() => {});
  if (workspaceStarted) return;
  let usingFace = true;
  let ask: { id: string; options: FaceOptions } | null = null;
  let note = "";
  let renew: ReturnType<typeof setTimeout> | undefined;
  startupStops.add(() => clearTimeout(renew));
  const post = async (path: string, body: unknown) => {
    if (workspaceStarted) throw Error("Reach is already open.");
    const signal = AbortSignal.any([startupConnection.signal, AbortSignal.timeout(15000)]);
    const response = await abortable(fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    }), signal);
    const value = await abortable(response.json(), signal);
    if (!response.ok)
      throw Error(value?.error || "Face ID sign-in isn't available right now.");
    return value;
  };
  const show = () =>
    render({
      title: `Open ${config.name}`,
      detail: note || "With Face ID on this phone. Nothing to install.",
      action: !ask && note
        ? {
            label: "Try again",
            onClick: () => {
              note = "";
              show();
              void load();
            },
          }
        : {
            label: ask ? "Continue with Face ID" : "Preparing Face ID…",
            onClick: tap,
            busy: !ask,
          },
      secondary: {
        label: "Sign in with Tailscale instead",
        onClick: () => {
          usingFace = false;
          clearTimeout(renew);
          void browserMode(config, wasm);
        },
      },
    });
  // Fetched ahead (Safari only shows Face ID straight from a tap), and
  // renewed before the two-minute challenge runs out.
  const load = async () => {
    if (workspaceStarted) return;
    clearTimeout(renew);
    try {
      ask = await post("/faceid/options", {});
      if (workspaceStarted || !usingFace) return;
      if (!ask?.id || !ask.options) throw Error("Couldn’t prepare Face ID. Try again.");
      renew = setTimeout(load, 100000);
    } catch (e) {
      if (workspaceStarted || !usingFace) return;
      ask = null;
      note = (e as Error).name === "TimeoutError" ? "Face ID didn’t respond in time." : (e as Error).message;
    }
    show();
  };
  function tap() {
    if (!ask || workspaceStarted) return;
    const { id, options } = ask;
    ask = null;
    note = "";
    clearTimeout(renew);
    const answer = signWithFaceId(options); // first thing in the tap
    render({
      title: `Opening ${config.name}…`,
      detail: "Complete the sign-in prompt to continue.",
      busy: true,
      status: "Checking your sign-in",
    });
    answer
      .then((credential) => post("/faceid/join", { id, credential }))
      .then(({ key, hostname, ticket }) => {
        if (workspaceStarted) return;
        saveTicket(ticket, config.origin);
        try {
          localStorage.setItem(FACE_DEVICE, "1");
        } catch {}
        return browserMode(config, wasm, null, { face: { key, hostname } });
      })
      .catch((e) => {
        if (workspaceStarted) return;
        note = faceIdError(e);
        void load();
      });
  }
  show();
  await load();
}

// The Tailscale app's saved approval for this computer, on this phone.
function hasAppApproval(config: StartConfig) {
  const host = new URL(config.origin).hostname;
  return compactPeers(readPrivatePeers("native")).some(peer => {
    try { return new URL(peer.url).hostname === host; } catch { return false; }
  });
}

const UNAVAILABLE_AFTER = 12000;
// App first, then the public link; again soon, then every few seconds, and
// at once when the phone comes back online or to the front. With
// `untilUnavailable`, gives up (false) once nothing answered for a while, so a
// phone that never had any route can still be offered a sign-in.
function keepTrying(
  ways: { app(): Promise<boolean>; public(): Promise<boolean> },
  { untilUnavailable = false }: { untilUnavailable?: boolean } = {},
) {
  return new Promise<boolean>((resolve) => {
    let timer = 0, tries = 0, busy = false, done = false, told = false;
    const started = Date.now();
    const finish = (opened = true) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      window.removeEventListener("online", now);
      window.removeEventListener("pageshow", now);
      window.removeEventListener("focus", now);
      document.removeEventListener("visibilitychange", now);
      startupConnection.signal.removeEventListener("abort", stop);
      resolve(opened);
    };
    const stop = () => finish();
    const attempt = async () => {
      if (done || busy) return;
      if (workspaceStarted || startupConnection.signal.aborted) return finish();
      clearTimeout(timer);
      if (document.hidden) return;
      busy = true;
      try {
        if (await ways.app() || await ways.public()) return finish();
      } catch { /* The next try asks again. */ }
      finally { busy = false; }
      if (done) return;
      tries++;
      // Nothing answers for a while (computer asleep, Reach stopped): say so
      // instead of a connecting screen that looks frozen. Trying goes on.
      if (!told && Date.now() - started >= UNAVAILABLE_AFTER) {
        if (untilUnavailable) return finish(false);
        told = true;
        render({
          title: "Reach isn’t available right now",
          detail: "Make sure your computer is on and Reach is running. Reach opens by itself as soon as it answers.",
          action: { label: "Try again", onClick: now },
        });
      }
      timer = window.setTimeout(attempt, Math.min(5000, 1000 * tries));
    };
    const now = () => { void attempt(); };
    window.addEventListener("online", now);
    window.addEventListener("pageshow", now);
    window.addEventListener("focus", now);
    document.addEventListener("visibilitychange", now);
    startupConnection.signal.addEventListener("abort", stop, { once: true });
    timer = window.setTimeout(attempt, 1000);
  });
}

async function main() {
  // Signing in with Face ID again: this browser's old device goes first.
  forgetIfFresh();
  // An agent's invitation opened in a browser: it stays unused, for the agent.
  // The steps the server put in the page (for agents that read pages as
  // text) give way to what the link is for.
  if (location.pathname === "/agent") {
    history.replaceState(null, "", "/agent");
    render({
      title: "This link is for an AI agent",
      detail:
        "Paste it in your agent’s chat (Claude Code, Codex…). It reads the steps here and joins by itself, then you approve its code in Reach.",
    });
    return;
  }
  capturePairingUrl(false);
  render({
    ...connectionLoading(),
    busy: true,
  });
  let config = await loadConfig();
  if (!config) {
    render({
      title: "Reach isn’t available right now",
      detail: "Make sure Reach is running on your computer, then try again.",
      action: { label: "Try again", onClick: () => location.reload() },
    });
    // Home Screen launches while the phone's network or Tailscale VPN is still
    // waking up recover automatically once the computer answers.
    config = await new Promise<StartConfig | null>((resolve) => {
      if (workspaceStarted || startupConnection.signal.aborted) return resolve(null);
      let checking = false;
      const cleanup = () => {
        clearInterval(timer);
        window.removeEventListener("online", retry);
        window.removeEventListener("pageshow", retry);
        window.removeEventListener("focus", retry);
        document.removeEventListener("visibilitychange", retry);
        startupConnection.signal.removeEventListener("abort", abort);
      };
      const abort = () => {
        cleanup();
        resolve(null);
      };
      const retry = () => {
        if (checking || document.hidden || workspaceStarted || startupConnection.signal.aborted)
          return;
        checking = true;
        void loadConfig()
          .then((found) => {
            if (!found) return;
            cleanup();
            resolve(found);
          })
          .finally(() => {
            checking = false;
          });
      };
      const timer = setInterval(retry, 3000);
      window.addEventListener("online", retry);
      window.addEventListener("pageshow", retry);
      window.addEventListener("focus", retry);
      document.addEventListener("visibilitychange", retry);
      startupConnection.signal.addEventListener("abort", abort, { once: true });
      startupStops.add(abort);
    });
    if (!config || workspaceStarted) return;
    render({
      ...connectionLoading(),
      busy: true,
    });
  }
  // An invitation: the key is single use; take it out of the address now.
  const guest =
    location.pathname === "/guest"
      ? resumeGuestStart(
          parseGuestLink(location.hash, config.origin),
          sessionStorage,
          localStorage,
        )
      : null;
  if (guest)
    history.replaceState(null, "", `/guest${guestHash(guest.invites)}`);
  const first = guest?.invites[0]?.origin;
  const target =
    first && first !== config.origin
      ? { ...config, origin: first, instance: "" }
      : config;
  const openPrivate = async (origin: string) => {
    if (!claimWorkspace()) return;
    capturePairingUrl(true);
    rememberPrivateConfig(config);
    installPrivateRouting();
    usePrivateWay("native");
    delete document.documentElement.dataset.connection;
    setHomeOrigin(origin);
    await openReach(() => import("./main"), view);
  };
  // Guest links retain their own origin. An owner always stays in the
  // original document, even when only the cross-port private API answers.
  if (guest && await probeDirect(target)) {
    location.replace(`${target.origin}/guest${guestHash(guest.invites)}`);
    return;
  }
  let nativeStart: ReturnType<typeof watchNativeStart> | null = null;
  if (!guest && new URL(config.origin).hostname === location.hostname) {
    const native = nativeStart = watchNativeStart(config, (peer) => {
      if (!claimWorkspace()) return;
      capturePairingUrl(true);
      rememberPrivateConfig(config);
      bindPrivatePeer(peer, "native");
      installPrivateRouting();
      if (browserNode) installTailnet(browserNode, tailnetSuffix(config.origin), "native");
      usePrivateWay("native");
      delete document.documentElement.dataset.connection;
      setHomeOrigin(peer.url);
      try { localStorage.setItem("reach.active", peer.id); } catch {}
      void openReach(() => import("./main"), view);
    });
    startupStops.add(native.stop);
    const [, privateHit] = await Promise.all([
      native.check(),
      probePrivateOrigin([config.home, config.origin], {
        timeoutMs: 850,
        expectedInstance: config.instance,
      }),
    ]);
    if (workspaceStarted) return;
    if (privateHit) {
      await openPrivate(privateHit);
      return;
    }
  }
  // Loading the saved relay below also defines reachTailnet. Snapshot the
  // preinstalled test runtime before that happens so a failed relay can
  // still use the signed gateway in production.
  const legacyTailnetMock = !!(globalThis as { reachTailnet?: unknown }).reachTailnet;
  // Restore only a previously approved browser identity. The native
  // watcher can still win while the relay starts. Both share one workspace.
  const restoreBrowser = async () => {
    if (guest || workspaceStarted || startupConnection.signal.aborted ||
        new URL(config.origin).hostname !== location.hostname || !readPrivatePeers("browser").length) return false;
    const currentOwner = compactPeers(readPrivatePeers("native")).find(peer => {
      try { return peer.transport !== "funnel" && new URL(peer.url).hostname === location.hostname; }
      catch { return false; }
    });
    const recovery = createPrivateRecovery(config, {
      current: () => null,
      selected: () => currentOwner,
      peers: way => way === "browser" ? readPrivatePeers(way).filter(peer =>
        !readPrivatePeers("native").some(saved => saved.token === peer.token)) : [],
      browser: async wake => {
        const node = await existingBrowserNode(config, { wake });
        return node && { node, fetch: (input, init) => tailnetFetch(node, input, init) };
      },
      handoff: ({ peer }) => {
        if (!claimWorkspace()) return;
        rememberPrivateConfig(config);
        try { localStorage.setItem("reach.browser.active", peer.id); } catch {}
        void openReach(() => import("./main"), view);
      },
    });
    startupStops.add(recovery.stop);
    try { await recovery.check(); }
    catch { /* The signed gateway still has to verify its own grant. */ }
    finally { recovery.stop(); startupStops.delete(recovery.stop); }
    return workspaceStarted || startupConnection.signal.aborted;
  };
  if (await restoreBrowser()) return;
  // Check the signed gateway only after both private paths.
  const publicOrigin = guest?.invites[0]?.origin
    ? `https://${new URL(guest.invites[0].origin).hostname}`
    : ownOrigin(config);
  const openPublic = async () => {
    if (!claimWorkspace()) return;
    if (!guest) capturePairingUrl(true);
    rememberPrivateConfig(config);
    activateFunnelTransport(publicOrigin, "funnel");
    document.documentElement.dataset.connection = "funnel";
    setHomeOrigin(publicOrigin);
    await openReach(() => import("./main"), view);
  };
  const publicProbe = async (timeoutMs: number): Promise<FunnelProbe> => {
    if (legacyTailnetMock) return "absent";
    const result = await funnelProbe(publicOrigin, {
      timeoutMs, expectedInstance: guest ? "" : config.instance,
    });
    if (result !== "changed" || workspaceStarted) return result;
    // The service worker snapshot can outlive the server process. Confirm
    // its replacement independently, keeping the pinned code and endpoints.
    const live = await fetchConfig(timeoutMs);
    if (!live?.instance || live.origin !== config.origin || live.home !== config.home ||
        workspaceStarted || startupConnection.signal.aborted) return "silent";
    const verified = await funnelProbe(publicOrigin, { timeoutMs, expectedInstance: live.instance });
    if (verified !== "ok" || workspaceStarted || startupConnection.signal.aborted) return "silent";
    config.instance = live.instance;
    return "ok";
  };
  const publicAnswers = async (timeoutMs: number) => (await publicProbe(timeoutMs)) === "ok";
  const firstPublic = await publicProbe(1500);
  if (firstPublic === "ok") {
    await openPublic();
    return;
  }
  // Never create an identity during route recovery. A client with
  // saved approvals keeps retrying them during a host outage.
  const ownNode = !!storeFor("reach.tailnet:").getState("_current-profile");
  if (!guest && (hasAppApproval(config) || (!ownNode && firstPublic === "silent"))) {
    const opened = await keepTrying({
      app: async () => {
        await nativeStart?.check();
        if (workspaceStarted) return true;
        const hit = await probePrivateOrigin([config.home, config.origin], { timeoutMs: 850, expectedInstance: config.instance });
        if (workspaceStarted) return true;
        if (!hit) return restoreBrowser();
        await openPrivate(hit);
        return true;
      },
      public: async () => {
        if (!await publicAnswers(2500) || workspaceStarted) return workspaceStarted;
        await openPublic();
        return true;
      },
    }, { untilUnavailable: !hasAppApproval(config) });
    if (opened || workspaceStarted || startupConnection.signal.aborted) return;
  }
  // 3. Compatibility fallback for older hosts without the signed Funnel device gateway.
  let used = false;
  try {
    used = localStorage.getItem(USED) === "1";
  } catch {}
  const wasm =
    used && config.tailnet ? fetch(`/tailnet/${config.tailnet.wasm}`, { signal: startupConnection.signal }) : null;
  void wasm?.catch(() => {});
  const joined = !!storeFor("reach.guest:").getState("_current-profile");
  const device = !!storeFor("reach.tailnet:").getState("_current-profile");
  if (!guest && !device) forgetSaved({ keepInterface: true });
  const faceOk =
    !guest && !!config.faceId && !!config.tailnet && (await faceIdReady());
  if (workspaceStarted) return;
  if (faceOk && !device) {
    await faceMode(config, wasm || fetch(`/tailnet/${config.tailnet!.wasm}`, { signal: startupConnection.signal }));
    return;
  }
  await browserMode(
    config,
    wasm,
    guest && (guest.key || joined) ? guest : null,
    { faceOk },
  );
}

void main().catch(() => {
  if (workspaceStarted || startupConnection.signal.aborted) return;
  render({
    title: "Reach couldn’t start the connection",
    detail: "Check your connection and try again.",
    action: { label: "Try again", onClick: () => location.reload() },
  });
});
