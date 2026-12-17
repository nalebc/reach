import WorkspaceSearch, { type WorkItem } from "./WorkspaceSearch";
// Before anything reads storage: a browser that refuses it still opens Reach.
import "./storage-fallback";
import { useTheme } from "./theme";
import { viewScope, useViewScroll } from "./view-memory";
import { useFleetConnections, type FleetConnection } from "./useFleetConnections";
import { watchInterfaceUpdates } from "./build-reload";
import { watchStalls } from "./stall-watch";
import { onAppResume } from "./page-visible";
import InterfaceUpdates from "./InterfaceUpdates";
import ConnectionReport from "./ConnectionReport";
import KeepInSync from "./KeepInSync";
import { OwnerSetupNotice, useOwnerConnection } from "./OwnerConnection";
import ConnectionStatus from "./ConnectionStatus";
import { ComputerSwitcher } from "./FleetMesh";
import {
  workspaceCapabilities,
  pageAccessible,
  type WorkspaceCapabilities,
} from "./capabilities";
import { useCodexAvailability } from "./useCodexAvailability";
import ScreenBoundary from "./ScreenBoundary";
import { reconnectUrl } from "./page-recovery";
import { lazyPage } from "./lazy-page";
import ConnectForm from "./ConnectForm";
import QuickLauncher from "./QuickLauncher";
import { ReconnectTimer } from "./reconnect";
import ScreenPopup from "./ScreenPopup";
import {
  useEffect,
  useMemo,
  useState,
  useCallback,
  useRef,
} from "react";
import {
  House,
  LayoutGrid,
  Workflow,
  ChevronDown,
  ChevronLeft,
  UsersRound,
  Settings,
  RefreshCw,
  RotateCw,
  Link2,
  LogOut,
  Check,
  Info,
  ScanLine,
  Bot,
  MessageCircle,
  SquareTerminal,
  ScreenShare,
  PanelLeft,
  Sun,
  Moon,
  MoreHorizontal,
} from "lucide-react";
import {
  isNative,
  onPairLink,
  scanPairCode,
  ScanCancelled,
  PairLink,
} from "./native";
import {
  Peer,
  Device,
  Session,
  readPeers,
  readPrivatePeers,
  guestPeers,
  savePeers,
  peersKey,
  activeKey,
  compactPeers,
  upsertPeer,
  reconcilePeers,
  sameComputer,
  normalizeUrl,
  request,
  post,
  platform,
  AgentRequest,
} from "./api";
import {
  Logo,
  Wifi,
  Modal,
  ErrorLine,
  Monitor,
  Folder,
  Terminal,
  AppWindow,
  ShieldCheck,
  ChevronRight,
} from "./ui";
import Files from "./Files";
import EverythingChat from "./EverythingChat";
import { openMacSetting, sendMacPassword, useAgentSessions, type AgentName, type MacPrompt } from "./agent-sessions";
import { useAgentLogos } from "./agent-logos";
import Apps from "./Apps";
import PeopleHub from "./PeopleHub";
import HomeLive from "./HomeLive";
import { WorkspaceAtmosphere, MotionToggle } from "./WorkspaceAtmosphere";
import { BrandCourier, ReachScene } from "./ReachIdentity";
import MascotIntro from "./MascotIntro";
import ComputerMenu from "./ComputerMenu";
import ToolsPage, { PinnedTools, usePinnedTools } from "./ToolsPage";
import "./workspace-navigation.css";
import WaitingComputerSheet, { type WaitingComputer } from "./WaitingComputer";
import MobileNav from "./MobileNav";
import NewSessionSheet from "./NewSessionSheet";
import { MonitorPlay } from "lucide-react";
import { homeOrigin, setHomeOrigin } from "./home-origin";
import { ensureDeviceKey } from "./device-transport";
import { tailnetSuffix, type StartConfig } from "./start-flow";
import { bindPrivatePeer, installTailnet, type TailnetNode } from "./tailnet-transport";
import { watchPrivateRecovery } from "./app-watch";
import { keepDoorKey } from "./door-key";
import { connectionName, connectionWay, tailscaleAppLink, useConnectionStatus } from "./connection";
import PhonePrompts from "./PhonePrompts";
import { accessChanged } from "./live-access";
import { useFleetJoin } from "./fleet-join";
import { FaceIdSettings } from "./FaceIdSettings";
import "./settings-list.css";
import { NotificationBell, NotificationCenter } from "./Notifications";
import { wantPrompt } from "./notification-focus";
import { lastPlace, openTarget, rememberPlace, wantNeed, withoutTarget, type OpenTarget } from "./deep-link";
import { backOne, currentEntry, currentView, leavingForReload, pageDepth, pushPage, replacePage, seedBase, stackDepth } from "./nav-history";
import { requestOpenThread } from "./handoffs";
import { scopeLabel } from "./scope-words";
import { useBackWithinReach } from "./back-within-reach";
// Screens with heavy code (remote screen, terminal engine, Codex chat) load
// when first opened, then quietly in the background once the app is idle.
const loadScreen = () => import("./Screen");
const loadSessions = () => import("./Sessions");
// Fetched again if the connection drops while they load (src/lazy-page.ts).
const Screen = lazyPage(loadScreen);
const TerminalView = lazyPage(() =>
  loadSessions().then((m) => ({ default: m.TerminalView })),
);
const pages = [
  { id: "overview", name: "Home", icon: House },
  { id: "tools", name: "Tools", icon: LayoutGrid },
  // Every Codex and Claude Code session on the computer.
  { id: "sessions", name: "Chats", icon: MessageCircle },
  { id: "files", name: "Files", icon: Folder },
  { id: "apps", name: "Apps", icon: AppWindow },
  { id: "terminal", name: "Terminals", icon: SquareTerminal },
  { id: "screen", name: "Screen", icon: ScreenShare },
  { id: "invite", name: "People", icon: UsersRound },
];
// Stable destinations on phones and tablets; overflow tools sit under Tools.
const mobileOrder = ["overview", "sessions", "screen", "terminal", "invite"];
// Off the menus for now (Oct 11): Apps opens only for an app an agent handed
// you (Home, notifications).
const offMenus = new Set(["apps"]);
const menuPages = pages.filter((p) => !offMenus.has(p.id));
// The apps Reach opens a chat in (a deep link or a saved history entry for
// anything else opens the page without one).
const CHAT_APPS = ["codex", "claude", "antigravity", "api"];
export default function App() {
  useEffect(() => watchInterfaceUpdates(), []);
  return (
    <WorkspaceAtmosphere>
      <ReachWorkspace />
    </WorkspaceAtmosphere>
  );
}
function ReachWorkspace() {
  const [peers, setPeers] = useState(() => compactPeers(readPeers())),
    [active, setActive] = useState(
      () => localStorage.getItem(activeKey()) || readPeers()[0]?.id || "",
    ),
    [page, setPage] = useState("overview"),
    [chatHomeRevision, setChatHomeRevision] = useState(0),
    [pairing, setPairing] = useState(false),
    [quickLaunch, setQuickLaunch] = useState(false),
    [deviceState, setDeviceState] = useState<{
      key: string;
      value: Device;
    } | null>(null),
    [error, setError] = useState(""),
    [connectionDenied, setConnectionDenied] = useState(false),
    [loading, setLoading] = useState(false),
    [notice, setNotice] = useState(""),
    [terminals, setTerminals] = useState<Session[]>([]),
    [chats, setChats] = useState<Session[]>([]),
    [terminalId, setTerminalId] = useState(""),
    [terminalSource, setTerminalSource] = useState("mac"),
    [chatId, setChatId] = useState(""),
    [newSession, setNewSession] = useState<{
      kind: string;
      path: string;
      root: number;
    } | null>(null),
    [computerMenu, setComputerMenu] = useState(false),
    [sidebarCompact, setSidebarCompact] = useState(false),
    [waitingSheet, setWaitingSheet] = useState<WaitingComputer | null>(null),
    [pairLink, setPairLink] = useState<PairLink | null>(null),
    [requests, setRequests] = useState<AgentRequest[]>([]),
    [deferred, setDeferred] = useState<string[]>([]);
  const workspaces = useRef<
    Record<
      string,
      {
        page: string;
        terminalId: string;
        terminalSource: string;
        chatId: string;
        files?: { root: number; dir: string };
      }
    >
  >({});
  const connections = useFleetConnections(peers);
  const peer = peers.find((p) => p.id === active) || peers[0];
  const hasPeer = Boolean(peer);
  const warmed = useRef(false);
  // Once a computer is paired and the workspace has settled, fetch the screens
  // that load on demand, so opening them later is instant without competing
  // with pairing requests on the welcome screen.
  useEffect(() => {
    if (!hasPeer || warmed.current) return;
    const warm = () => {
      warmed.current = true;
      void Promise.all([loadScreen(), loadSessions()]).catch(() => {
        warmed.current = false;
      });
    };
    let idle: number | undefined;
    const timer = setTimeout(() => {
      if ("requestIdleCallback" in window) idle = requestIdleCallback(warm);
      else warm();
    }, 3000);
    return () => {
      clearTimeout(timer);
      if (idle !== undefined && "cancelIdleCallback" in window)
        cancelIdleCallback(idle);
    };
  }, [hasPeer]);
  const peerKey = peer ? `${peer.id}:${peer.url}:${peer.token}` : "";
  type RecentFile = { root: number; dir: string; path: string; name: string };
  const recentFile = useRef<RecentFile | null>(null);
  const resumeFile = useRef<RecentFile | null>(null);
  const currentPeerKey = useRef(peerKey);
  currentPeerKey.current = peerKey;
  const device = deviceState?.key === peerKey ? deviceState.value : null;
  const privateHandoff = useRef(new Set<string>());
  const routeRevision = useRef(0);
  const recoveryCurrent = useRef<{ peer: Peer; device: Device } | null>(null);
  recoveryCurrent.current = peer && device ? { peer, device } : null;
  const recoverySelected = useRef(peer);
  recoverySelected.current = peer;
  const beginBrowserApproval = (config: StartConfig, node: TailnetNode) => {
    if (recoveryCurrent.current || guestPeers()) return;
    connectionGeneration.current++;
    deviceRequest.current?.abort();
    routeRevision.current++;
    // A legacy client without a registered owner proof needs ordinary
    // browser approval. Keep the native credentials on their original route.
    for (const saved of readPrivatePeers("native")) bindPrivatePeer(saved, "native");
    installTailnet(node, tailnetSuffix(config.origin), "browser");
    document.documentElement.dataset.connection = "browser";
    setHomeOrigin(config.origin);
    const saved = readPrivatePeers("browser");
    setDeviceState(null);
    setPeers(saved);
    setActive(saved[0]?.id || "");
    setError("");
  };

  useEffect(() => {
    if (guestPeers() || peer?.transport === "funnel" || (device && (device.access?.kind !== "device" || !device.access.scopes.includes("admin")))) return;
    return watchPrivateRecovery({
      current: () => recoveryCurrent.current,
      selected: () => recoverySelected.current,
      handoff: ({ peer: next, peers: saved, device: checked }) => {
        routeRevision.current++;
        // Invalidate the source refresh synchronously. Its response could be
        // queued before React runs the old connection effect's cleanup.
        connectionGeneration.current++;
        deviceRequest.current?.abort();
        const key = `${next.id}:${next.url}:${next.token}`;
        currentPeerKey.current = key;
        privateHandoff.current.add(key);
        deviceRetry.current.reset();
        // The destination was authenticated before the route changed. Keep
        // this same computer's composer, attachments and pending sends mounted.
        setDeviceState({ key, value: checked });
        setError("");
        setConnectionDenied(false);
        setPeers(saved);
        setActive(next.id);
        try {
          localStorage.setItem(activeKey(), next.id);
        } catch { /* Keep the current handoff when storage is full. */ }
      },
    });
  }, [peerKey, device?.access?.kind, device?.access?.scopes.join(" ")]);
  const setDevice = (value: Device | null) => {
    if (currentPeerKey.current !== peerKey) return;
    setDeviceState((prev) =>
      value ? { key: peerKey, value } : prev && prev.key !== peerKey ? prev : null,
    );
  };
  const [codexRevision, setCodexRevision] = useState(0);
  const codexStatus = useCodexAvailability(peer, device, codexRevision);
  const features = workspaceCapabilities(device, codexStatus);
  const featuresRef = useRef(features);
  featuresRef.current = features;
  // Every Codex and Claude Code session, found as soon as Reach connects (owner only).
  const chatPeer =
    device && peer && pageAccessible("sessions", features) ? peer : null;
  // The chat list's revision, as the Mac's live connection tells it: the list
  // is read when it changes, not every few seconds.
  const liveChanges = chatPeer ? connections[chatPeer.id]?.changes : undefined;
  const sessionsRevision = useMemo(() => {
    try {
      const value = liveChanges ? JSON.parse(liveChanges).sessions : undefined;
      return typeof value === "string" ? value : undefined;
    } catch {
      return undefined;
    }
  }, [liveChanges]);
  const agentFeed = useAgentSessions(chatPeer, undefined, sessionsRevision);
  const agentLogos = useAgentLogos(chatPeer);
  const pageIcon = (p: (typeof pages)[number], size: number) => <p.icon size={size} />;
  const agentsWaiting = (agentFeed.sessions || []).filter(
    (s) => s.status === "waiting",
  ).length;
  const [workflowTarget, setWorkflowTarget] = useState<string | null>(null);
  const [chatTarget, setChatTarget] = useState<{
    agent: AgentName;
    id: string;
  } | null>(null);
  const { pinned, toggle: togglePin, move: movePin } = usePinnedTools();
  const visiblePages = menuPages.filter((p) => pageAccessible(p.id, features));
  useEffect(() => {
    recentFile.current = null;
    resumeFile.current = null;
  }, [peerKey, features.files]);
  const mobilePages = visiblePages
    .filter((p) => mobileOrder.includes(p.id))
    .sort((a, b) => mobileOrder.indexOf(a.id) - mobileOrder.indexOf(b.id));
  const connectionGeneration = useRef(0);
  useEffect(() => {
    if (device && !pageAccessible(page, features))
      setPage("overview");
    if (!features.shortcuts) setQuickLaunch(false);
    if (
      newSession &&
      !(newSession.kind === "terminal" ? features.terminal : features.codex)
    )
      setNewSession(null);
  }, [
    device,
    codexStatus.state,
    page,
    features.shortcuts,
    features.codex,
    features.terminal,
    newSession,
  ]);
  const mainScroll = useViewScroll<HTMLElement>(viewScope(peer, page), page !== "sessions" && page !== "files", !!device);
  useEffect(() => {
    const previous = history.scrollRestoration;
    history.scrollRestoration = "manual";
    return () => { history.scrollRestoration = previous; };
  }, []);
  useEffect(() => setQuickLaunch(false), [peer?.id]);
  useEffect(() => {
    const revision = routeRevision.current;
    const original = localStorage.getItem(peersKey());
    const saved = readPeers();
    if (!saved.length) return;
    const controller = new AbortController();
    let current = true;
    const timeout = setTimeout(() => controller.abort(), 8000);
    void reconcilePeers(saved, (candidate) =>
      request<Device>(candidate, "/api/device", { signal: controller.signal }),
    )
      .then((next) => {
        // A pairing/removal made while checks ran always wins over this migration.
        if (!current || revision !== routeRevision.current || localStorage.getItem(peersKey()) !== original)
          return;
        const previous =
          saved.find((p) => p.id === localStorage.getItem(activeKey())) ||
          saved[0];
        savePeers(next);
        setPeers(next);
        const selected = next.find((p) => sameComputer(p, previous)) || next[0];
        if (selected) {
          setActive(selected.id);
          localStorage.setItem(activeKey(),selected.id);
        }
      })
      .finally(() => clearTimeout(timeout));
    return () => {
      current = false;
      clearTimeout(timeout);
      controller.abort();
    };
  }, []);

  useEffect(() => onPairLink(setPairLink), []);
  const toast = useCallback((s: string) => setNotice(s), []);
  useEffect(() => {
    if (notice) {
      const t = setTimeout(() => setNotice(""), 5000);
      return () => clearTimeout(t);
    }
  }, [notice]);
  // Said only when the computer comes back after the phone showed it out of
  // reach, never on a plain open (src/back-within-reach.ts).
  const forgetLost = useBackWithinReach({
    peer,
    pageLost: !loading && !!error && !device,
    presence: peer ? connections[peer.id]?.state : undefined,
    workspace: !!device && !error,
    announce: toast,
  });
  // A terminal refresh must not wait on an unrelated approval read. Only
  // apply newer results for this workspace. A temporary outage is not an
  // empty list, but a permission refusal must discard the old contents.
  const listSequence = useRef(0);
  const appliedLists = useRef({ terminal: 0, codex: 0, agents: 0 });
  const refreshSessions = useCallback(() => {
    if (!peer || currentPeerKey.current !== peerKey) return;
    const generation = connectionGeneration.current;
    const sequence = ++listSequence.current;
    const readList = async <T,>(
      feature: keyof typeof appliedLists.current,
      endpoint: string,
      apply: (list: T[]) => void,
    ) => {
      let list: T[] = [];
      if (featuresRef.current[feature]) {
        try {
          const result = await request<T[]>(peer, endpoint);
          if (!Array.isArray(result)) return;
          list = result;
        } catch (error) {
          const status = (error as { status?: number }).status;
          if (feature !== "agents" && status !== 401 && status !== 403) return;
        }
      }
      if (generation !== connectionGeneration.current || currentPeerKey.current !== peerKey ||
          sequence < appliedLists.current[feature]) return;
      appliedLists.current[feature] = sequence;
      apply(featuresRef.current[feature] ? list : []);
    };
    const selected = (list: Session[]) => (old: string) =>
      list.some(s => s.id === old) ? old : list[0]?.id || "";
    void readList<Session>("terminal", "/api/terminals", list => {
      setTerminals(list);
      if (featuresRef.current.terminal) setTerminalId(selected(list));
    });
    void readList<Session>("codex", "/api/chats", list => {
      setChats(list);
      if (featuresRef.current.codex) setChatId(selected(list));
    });
    void readList<AgentRequest>("agents", "/api/agents/requests", setRequests);
  }, [peerKey]);
  useEffect(() => {
    refreshSessions();
  }, [
    refreshSessions,
    features.terminal,
    features.codex,
    features.activity,
    features.agents,
  ]);
  const decide = async (r: AgentRequest, decision: "approve" | "deny") => {
    if (!peer) return;
    try {
      await post(peer, `/api/agents/requests/${r.id}`, { decision });
      toast(
        decision === "approve"
          ? `${r.name} can now reach ${peer.name}`
          : `Denied ${r.name}`,
      );
    } catch (e) {
      toast((e as Error).message);
    }
    setRequests((list) => list.filter((x) => x.id !== r.id));
    refreshSessions();
  };
  const scan = async () => {
    try {
      setPairLink(await scanPairCode());
    } catch (e) {
      if (!(e instanceof ScanCancelled)) toast((e as Error).message);
    }
  };
  const authorizeSheet = pairLink && (
    <AuthorizeSheet
      link={pairLink}
      onClose={() => setPairLink(null)}
      onPaired={(p) => {
        setPairLink(null);
        paired(p);
      }}
    />
  );
  const deviceRetry = useRef(new ReconnectTimer());
  const refreshDeviceRef = useRef<(quiet?: boolean) => void>(() => {});
  const deviceRequest = useRef<AbortController | null>(null);
  const loadDevice = useCallback(
    (quiet = false) => {
      if (!peer) return;
      const targetKey = `${peer.id}:${peer.url}:${peer.token}`;
      if (currentPeerKey.current !== targetKey) return;
      deviceRequest.current?.abort();
      const controller = new AbortController();
      deviceRequest.current = controller;
      const generation = connectionGeneration.current;
      if (!quiet) {
        setLoading(true);
        setError("");
        setConnectionDenied(false);
      }
      request<Device>(peer, "/api/device", {
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(12000),
        ]),
      })
        .then((value) => {
          if (
            controller.signal.aborted ||
            generation !== connectionGeneration.current ||
            currentPeerKey.current !== targetKey
          )
            return;
          deviceRetry.current.reset();
          setDevice(value);
          setError("");
          setConnectionDenied(false);
          keepDoorKey(peer);
        })
        .catch((e) => {
          if (
            controller.signal.aborted ||
            generation !== connectionGeneration.current ||
            currentPeerKey.current !== targetKey
          )
            return;
          // A status refresh can fail while the independent screen/input
          // sockets are healthy. Keep the current workspace mounted during
          // that retry; only revoked access discards its device immediately.
          if ([401, 403].includes(e.status)) setDevice(null);
          setConnectionDenied([401, 403].includes(e.status));
          setError(e.message);
          if (![401, 403].includes(e.status))
            deviceRetry.current.schedule(() => refreshDeviceRef.current(true));
          else deviceRetry.current.cancel();
        })
        .finally(() => {
          if (
            !controller.signal.aborted &&
            generation === connectionGeneration.current &&
            currentPeerKey.current === targetKey
          )
            setLoading(false);
        });
    },
    [peer?.id, peer?.url, peer?.token],
  );
  refreshDeviceRef.current = loadDevice;
  // The live connection is back (Reach restarted, the network returned):
  // the computer answers again now, so a failed status check is retried at
  // once instead of after its backoff (up to 30 s of "Reconnecting…" or the
  // can't-reach page while everything already worked, Nov 29).
  const liveState = peer ? connections[peer.id]?.state : undefined;
  const liveWas = useRef(liveState);
  useEffect(() => {
    const was = liveWas.current;
    liveWas.current = liveState;
    if (liveState !== "connected" || was === "connected") return;
    if (deviceRetry.current.waiting()) deviceRetry.current.wake();
  }, [liveState]);
  const refreshDevice = useCallback(() => {
    deviceRetry.current.cancel();
    setCodexRevision((n) => n + 1);
    loadDevice();
  }, [loadDevice]);
  // The computer's live connection says when its lists change, so they're
  // refetched then, plus a slow safety refresh. Computers that don't send
  // that (older Reach) are polled as before.
  const live = peer ? connections[peer.id]?.changes : undefined;
  const liveRef = useRef(live);
  liveRef.current = live;
  const seenChanges = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!live) return;
    const previous = seenChanges.current;
    seenChanges.current = live;
    if (previous !== undefined && previous !== live) refreshSessions();
    // What this device may use changed: its pages follow, no new link.
    if (accessChanged(previous, live)) refreshDeviceRef.current(true);
  }, [live, refreshSessions]);
  useEffect(() => {
    const handoff = privateHandoff.current.delete(peerKey);
    if (currentPeerKey.current !== peerKey) return;
    seenChanges.current = undefined;
    connectionGeneration.current++;
    deviceRetry.current.reset();
    if (!handoff) {
      setDevice(null);
      setTerminals([]);
      setChats([]);
      setRequests([]);
    }
    refreshDevice();
    refreshSessions();
    let ticks = 0;
    const t = setInterval(() => {
      ticks++;
      if (document.hidden) return;
      if (!liveRef.current || ticks % 12 === 0) refreshSessions();
    }, 5000);
    const wake = () => {
      if (!document.hidden) loadDevice(true);
    };
    const stopResume = onAppResume(() => {
      refreshSessions();
      loadDevice(true);
    });
    const capabilitiesTimer = setInterval(wake, 30000);
    window.addEventListener("online", wake);
    return () => {
      deviceRetry.current.cancel();
      deviceRequest.current?.abort();
      window.removeEventListener("online", wake);
      stopResume();
      connectionGeneration.current++;
      clearInterval(t);
      clearInterval(capabilitiesTimer);
    };
  }, [peer?.id, peer?.url, peer?.token]);
  // Agents & people, opened with its invitation ("invite:new", from Home).
  const [inviteStart, setInviteStart] = useState<{ kind: "person" | "browser" | "choose"; at: number } | null>(null);
  // The back stack (src/nav-history.ts). Home is this document's first
  // entry; a tab sits one above it (switching tabs replaces it, so back from
  // any tab is Home, then out of Reach); a page opened from Tools, Settings or
  // a card pushes one more; a chat or a sub-page pushes its own on top.
  // `pageAt` is the entry of the page shown.
  const pageAt = useRef(0);
  const pageNow = useRef(page);
  pageNow.current = page;
  // When this page stops answering, the computer keeps a note of it
  // (src/stall-watch.ts): only on the owner's own private connection.
  const stallPeer = useRef(peer);
  stallPeer.current = peer;
  useEffect(() => watchStalls(async (reports) => {
    const target = stallPeer.current;
    if (!target || connectionWay(target) === "public") return "later";
    try {
      await request(target, "/api/reach/stalls", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reports }), signal: AbortSignal.timeout(10000) });
      return "taken";
    } catch (error) {
      const status = (error as { status?: number }).status;
      return status === 401 || status === 403 || status === 400 ? "refused" : "later";
    }
  }, { page: () => pageNow.current || "", route: () => (stallPeer.current ? connectionWay(stallPeer.current) : "") }), []);
  const afterStep = useRef<(() => void) | null>(null);
  // A root-tab switch discards that section's deeper entries before moving
  // on. Ordinary page navigation keeps them, so Back restores the exact
  // view underneath. The nested view must finish its own pop before a tab
  // replaces that entry.
  const leaveTo = (i: number, then: () => void) => {
    // Already on the way (a double tap): the entry isn't reached yet, and a
    // second step from it would run past Home, out of this page.
    if (afterStep.current) return;
    const n = stackDepth() - i;
    if (n <= 0) return then();
    if (window.history.length <= 1) {
      seedBase();
      return then();
    }
    afterStep.current = then;
    window.history.go(-n);
    // A browser that never says it got there still goes on.
    setTimeout(() => {
      if (afterStep.current !== then) return;
      afterStep.current = null;
      then();
    }, 350);
  };
  useEffect(() => {
    const onPop = () => {
      const then = afterStep.current;
      if (then) {
        afterStep.current = null;
        then();
        return;
      }
      if (leavingForReload()) return;
      // Back (or forward): the page that entry belongs to, as it was.
      const view = currentView();
      const next = view?.page || "overview";
      const saved = currentEntry();
      const chat = saved.reachChatTarget as { agent: AgentName; id: string } | undefined;
      // An entry an older Reach saved for an app it no longer chats in: the
      // page opens, with no chat picked, instead of a chat that can't open.
      if (next === "sessions" && saved.reachChat && chat && CHAT_APPS.includes(chat.agent)) setChatTarget(chat);
      if (next === pageNow.current) return;
      pageAt.current = pageDepth();
      setPage(next);
      setComputerMenu(false);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const navigate = (
    to: string,
    { opening = false, detail = false, chat, then }: {
      opening?: boolean;
      detail?: boolean;
      chat?: { agent: AgentName; id: string };
      then?: () => void;
    } = {},
  ) => {
    if (to === "workflows") {
      if (features.owner) openTargetNow({ page: "sessions", workflow: "all" });
      return;
    }
    const id = to.startsWith("invite") ? "invite" : to;
    if (id === "invite")
      setInviteStart(to === "invite:new" ? { kind: "choose", at: Date.now() } : null);
    if (!pageAccessible(id, features)) return;
    // Re-selecting Chat is a shortcut to its root, from any nested view.
    // Keep the chosen provider and shared feed; discard only local navigation.
    // Not when going there to open a chat (a notification's): that would
    // drop the chat it was just given.
    const chatRoot = id === "sessions" && page === "sessions" && !opening;
    const show = () => {
      if (chatRoot) {
        setWorkflowTarget(null);
        setChatTarget(null);
        setLinkTarget(null);
        setChatHomeRevision((n) => n + 1);
      }
      setPage(id);
      setComputerMenu(false);
      then?.();
    };
    // Already there (a notification's chat on Chat): the chat pushes its own.
    if (id === page && !chatRoot) return show();
    // A chat opened straight from Home or a notification sits on the page
    // it came from (Back returns there), even though Chat is a tab.
    if (id === "overview" || id === "tools" || (mobileOrder.includes(id) && !detail && !opening)) return toTab(id, show);
    if (chatRoot) return leaveTo(pageAt.current, show);
    // Keep the exact view underneath: Settings opened from a conversation
    // returns to that conversation, not its list or the Tools page.
    const at = stackDepth();
    const marks = chat ? { reachChat: true, reachChatTarget: chat } : {};
    pushPage(id, at, marks);
    pageAt.current = at + 1;
    show();
  };
  const goBack = () => {
    if (!backOne(() => navigate("overview"))) navigate("overview");
  };
  const openChat = (chat: { agent: AgentName; id: string }) => {
    setChatTarget(chat);
    navigate("sessions", { opening: true, chat });
  };
  // Home is the first entry; any other tab the one above it.
  const toTab = (id: string, then: () => void) => {
    const at = pageAt.current;
    if (id === "overview")
      return leaveTo(0, () => {
        replacePage("overview", 0);
        pageAt.current = 0;
        then();
      });
    leaveTo(Math.min(at, 1), () => {
      if (at === 0) pushPage(id, 0);
      else replacePage(id, 1);
      pageAt.current = 1;
      then();
    });
  };
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  // A page that started a Reach terminal opens it here.
  useEffect(() => {
    const open = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      if (typeof id !== "string" || !id || !pageAccessible("terminal", featuresRef.current)) return;
      setTerminalId(id);
      navigateRef.current("terminal", { then: () => setTerminalSource("reach") });
    };
    window.addEventListener("reach:open-terminal", open);
    return () => window.removeEventListener("reach:open-terminal", open);
  }, []);
  // A notification's link (?page=…): opened once Reach knows what this phone
  // may see, then dropped from the address so a reload doesn't open it again.
  // With Reach already open, the service worker passes the link instead.
  const [linkTarget, setLinkTarget] = useState<OpenTarget | null>(() => {
    const target = openTarget(location.href);
    // This document's first entry is Home, under whatever opens next (the
    // link's chat, or where a reload was): back from it lands here, never
    // on an entry of the page before the reload (src/nav-history.ts).
    seedBase(target ? withoutTarget(location.href) : undefined);
    // Without one, a reload comes back to where you were.
    return target || lastPlace(active);
  });
  useEffect(() => {
    if (peer) rememberPlace(peer.id, { page });
  }, [page, peer?.id]);
  useEffect(() => {
    const message = (event: MessageEvent) => {
      if (event.data?.type === "reach-open" && typeof event.data.url === "string") {
        const target = openTarget(event.data.url);
        if (target) setLinkTarget(target);
      }
    };
    navigator.serviceWorker?.addEventListener("message", message);
    return () => navigator.serviceWorker?.removeEventListener("message", message);
  }, []);
  useEffect(() => {
    if (!linkTarget || !peer || !device) return;
    if (linkTarget.computer && ![peer.id, peer.computerId].includes(linkTarget.computer)) {
      const computer = peers.find((p) => [p.id, p.computerId].includes(linkTarget.computer));
      if (computer) { setActive(computer.id); localStorage.setItem(activeKey(), computer.id); }
      return;
    }
    if (!pageAccessible(linkTarget.page, features)) return;
    openTargetNow(linkTarget);
    setLinkTarget(null);
  }, [linkTarget, peer?.id, device, features]);
  // A Mac dialog to answer on the live screen (from a "Show on screen" card),
  // and the page to go back to after.
  const [screenAsk, setScreenAsk] = useState<{ prompt: MacPrompt; from: string } | null>(null);
  const showOnScreen = features.screen
    ? (prompt: MacPrompt) => {
        setScreenAsk({ prompt, from: page });
        navigate("screen", { detail: true });
      }
    : undefined;
  // Only the owner who just completed pairing gets first-run setup.
  // Opening an old shortcut or joining a fleet cannot opt another peer in.
  const [newPair, setNewPair] = useState("");
  useEffect(() => {
    if (newPair && newPair !== peerKey) setNewPair("");
  }, [newPair, peerKey]);
  const paired = (p: Peer) => {
    const next = upsertPeer(peers, { ...p, pairedAt: Date.now() });
    savePeers(next);
    setNewPair(`${p.id}:${p.url}:${p.token}`);
    setPeers(next);
    setActive(p.id);
    localStorage.setItem(activeKey(),p.id);
    setPairing(false);
    setPage("overview");
    // Paired by hand (a new computer, or "Pair again"): news, and it says so.
    forgetLost();
    toast(`${p.name} is within reach`);
  };
  // Your linked computers join by themselves (src/fleet-join.ts).
  const waitingComputers = useFleetJoin(peer, peers, deviceLabel(), (p) => {
    // A computer this phone already has (saved under another address) is
    // only refreshed: joining it again on an open or a computer switch isn't
    // news. Only a computer new to this phone is announced.
    const known = peers.some((old) => sameComputer(old, p));
    setPeers((old) => {
      const next = upsertPeer(old, { ...p, pairedAt: Date.now() });
      savePeers(next);
      return next;
    });
    if (!known) toast(`${p.name} is within reach`);
  });
  const choose = (id: string, then?: () => void) => {
    if (id === peer?.id) return;
    if (peer)
      workspaces.current[peer.id] = {
        ...workspaces.current[peer.id],
        page,
        terminalId,
        terminalSource,
        chatId,
      };
    // The other computer's page, as a tab: the chat or sub-page open on this
    // one closes first (see leaveTo).
    toTab(workspaces.current[id]?.page || "overview", () => {
      switchTo(id);
      then?.();
    });
  };
  const switchTo = (id: string) => {
    // Invalidate old host responses before rendering the new input target.
    connectionGeneration.current++;
    const saved = workspaces.current[id];
    setActive(id);
    localStorage.setItem(activeKey(),id);
    setPage(saved?.page || "overview");
    setTerminalId(saved?.terminalId || "");
    setTerminalSource(saved?.terminalSource || "reach");
    setChatId(saved?.chatId || "");
    setNewSession(null);
    setWorkflowTarget(null);
    setComputerMenu(false);
    setQuickLaunch(false);
    // The computer you pick wins over a link still waiting for another one
    // (a chat opened on a computer that never answered): it doesn't pull you
    // back there once this one loads.
    setLinkTarget(null);
  };
  const session = (kind: string, path = "", root = 0) => {
    if (kind === "terminal" ? features.terminal : features.codex)
      setNewSession({ kind, path, root });
  };
  const onboarding = !!peerKey && newPair === peerKey && !!device && !guestPeers();
  const ownerConnection = useOwnerConnection(peer, device, {
    onboarding,
    beginBrowser: beginBrowserApproval,
    reconnect: !device && !loading && !!error && !connectionDenied && !guestPeers(),
  });
  const connectionAction = features.owner && (ownerConnection.setup.state === "setup" || ownerConnection.setup.state === "error" ||
    (ownerConnection.setup.state === "signin" && !!ownerConnection.setup.url));
  if (!peers.length)
    return (
      <>
        <Welcome onPaired={paired} onScan={scan} />
        {authorizeSheet}
        {notice && (
          <div className="toast" role="status">
            <Info size={17} />
            {notice}
          </div>
        )}
      </>
    );
  // Opens what a notification (or the bell's list) points at, in one go:
  // the chat itself, the app handed to you, or the request opened for review.
  function openTargetNow(target: OpenTarget) {
    if (target.page === "sessions" && target.workflow) {
      setChatTarget(null);
      setWorkflowTarget(target.workflow);
    }
    if (target.page === "sessions" && target.agent && target.id) setWorkflowTarget(null);
    if (target.page === "sessions" && target.agent && target.id && target.prompt)
      wantPrompt({ agent: target.agent, session: target.id, id: target.prompt });
    if (target.page === "sessions" && CHAT_APPS.includes(target.agent || "") && target.id)
      setChatTarget({ agent: target.agent as AgentName, id: target.id });
    if (target.page === "apps" && target.threadId) requestOpenThread(peer.id, target.threadId);
    if (target.needs) wantNeed(target.needs);
    const chat = target.page === "sessions" && target.id && CHAT_APPS.includes(target.agent || "")
      ? { agent: target.agent as AgentName, id: target.id } : undefined;
    navigate(target.page, { opening: true, chat });
  }
  const work: WorkItem[] = [];
  if (features.terminal) {
    const running = terminals.filter(t => t.status === "running");
    running.sort((a,b) => Number(b.id === terminalId) - Number(a.id === terminalId) || Date.parse(b.createdAt) - Date.parse(a.createdAt));
    for (const t of running) work.push({
      kind: "terminal", id: t.id, title: t.name, detail: "Terminal · Running",
      open: () => navigate("terminal", { then: () => { setTerminalSource("reach"); setTerminalId(t.id); } }),
    });
  }
  const lastFile = recentFile.current;
  if (lastFile && features.files && page !== "files" && device?.roots.some(root => root.id === lastFile.root)) {
    work.push({
      kind: "files", id: lastFile.path, title: lastFile.name, detail: "Files · Recently opened",
      open: () => navigate("files", { then: () => { resumeFile.current = lastFile; } }),
    });
  }
  if (features.owner && chatPeer?.id === peer.id) {
    const recent = (agentFeed.sessions || []).filter(s => !s.archived).sort((a,b) => b.updatedAt - a.updatedAt);
    for (const s of recent.slice(0, 12)) work.push({
      kind: "sessions", id: s.agent + ":" + s.id, title: s.title || "Untitled chat",
      detail: s.agent + " · " + s.status,
      open: () => openChat({ agent: s.agent, id: s.id }),
    });
  }
  return (
    <NotificationCenter peer={peer} enabled={!!device && !!features.settings} changes={live} onOpen={({ target }) => openTargetNow(target)}>
    <div className={`app-shell${sidebarCompact ? " sidebar-compact" : ""}`}>
      <aside className="sidebar">
        <div className="sidebar-head">
          <Logo companion={page !== "overview" && page !== "screen"} />
          <button
            className="icon-button sidebar-collapse"
            aria-label="Toggle sidebar"
            aria-pressed={sidebarCompact}
            title="Toggle sidebar"
            onClick={() => setSidebarCompact((c) => !c)}
          >
            <PanelLeft size={18} />
          </button>
        </div>
        <nav>
          {visiblePages
            .filter((p) => p.id === "overview")
            .map((p) => (
              <button
                key={p.id}
                className={page === p.id ? "active" : ""}
                aria-current={page === p.id ? "page" : undefined}
                title={p.name}
                onClick={() => navigate(p.id)}
              >
                {pageIcon(p, 19)}
                <span className="nav-label">{p.name}</span>
              </button>
            ))}
          <div className="workspace-label">Workspace</div>
          {visiblePages
            .filter((p) => ["sessions", "screen", "terminal", "files"].includes(p.id))
            .map((p) => (
              <button
                key={p.id}
                className={page === p.id ? "active" : ""}
                aria-current={page === p.id ? "page" : undefined}
                title={p.name}
                onClick={() => navigate(p.id)}
              >
                {pageIcon(p, 19)}
                <span className="nav-label">{p.name}</span>
                {p.id === "sessions" && agentsWaiting > 0 && (
                  <span className="nav-count">{agentsWaiting}</span>
                )}
                {p.id === "terminal" &&
                  terminals.filter((s) => s.status === "running").length > 0 && (
                    <span className="nav-count">
                      {terminals.filter((s) => s.status === "running").length}
                    </span>
                  )}
              </button>
            ))}
          {features.owner && (
            <button title="Workflows" onClick={() => navigate("workflows")}>
              <Workflow size={19} />
              <span className="nav-label">Workflows</span>
            </button>
          )}
          {features.owner && <div className="workspace-label">Manage</div>}
          {visiblePages
            .filter((p) => p.id === "invite")
            .map((p) => (
              <button
                key={p.id}
                className={page === p.id ? "active" : ""}
                aria-current={page === p.id ? "page" : undefined}
                title={p.name}
                onClick={() => navigate(p.id)}
              >
                {pageIcon(p, 19)}
                <span className="nav-label">{p.name}</span>
              </button>
            ))}
          {features.settings && (
            <button
              className={`settings-nav ${page === "settings" ? "active" : ""}`}
              aria-current={page === "settings" ? "page" : undefined}
              title="Settings"
              onClick={() => navigate("settings")}
            >
              <Settings size={19} />
              <span className="nav-label">Settings</span>
            </button>
          )}
        </nav>
        <div className="sidebar-bottom">
          <button
            className="sidebar-device-card"
            aria-label={`${device?.name || peer.name}, switch computer`}
            onClick={() => setComputerMenu(true)}
          >
            <Monitor size={19} />
            <span className="sidebar-device-copy">
              <strong>{device?.name || peer.name}</strong>
              <small>
                <i className={`status-dot ${device && !error ? "" : "off"}`} aria-hidden="true" />
                {device?.paused ? "Paused" : device && !error ? "Connected" : "Offline"}
              </small>
            </span>
            <MoreHorizontal className="sidebar-device-more" size={16} aria-hidden="true" />
          </button>
        </div>
      </aside>
      <div className="main-shell">
        <header className="topbar">
          {(features.files || features.owner) && (
            <button className="icon-button workspace-all-tools" aria-label="All tools"
              aria-pressed={page === "tools"} onClick={() => navigate("tools")}>
              <LayoutGrid size={20} />
            </button>
          )}
          <button
            className="workspace-computer"
            aria-label={`${device?.name || peer.name}, switch computer`}
            aria-haspopup="dialog"
            aria-expanded={computerMenu}
            onClick={() => setComputerMenu(true)}
          >
            <i
              className={`status-dot ${device && !error ? "" : "off"}`}
              aria-hidden="true"
            />
            <span>{page === "overview" ? "Home" : device?.name || peer.name}</span>
            <ChevronDown size={16} aria-hidden="true" />
          </button>
          <div className="mobile-brand">
            <Logo companion={page !== "overview" && page !== "screen"} />
          </div>
          <div className="topbar-crumb">
            <strong>
              {pages.find((p) => p.id === page)?.name || "Settings"}
            </strong>
          </div>
          <div className="topbar-right">
            {device && <WorkspaceSearch key={peer.id} features={features} navigate={navigate} page={page}
              items={work} switchComputer={() => setComputerMenu(true)} shortcuts={() => setQuickLaunch(true)} />}
            <NotificationBell compact />
            {features.settings && (
              <button
                className="icon-button workspace-settings"
                aria-label="Settings"
                title={connectionAction ? "Settings · Finish browser access" : "Settings"}
                aria-describedby={connectionAction ? "owner-connection-attention" : undefined}
                onClick={() => navigate("settings")}
              >
                <Settings size={20} />
                {connectionAction && <><i className="connection-attention-dot" aria-hidden="true" /><span id="owner-connection-attention" hidden>Browser access needs attention in Connection settings.</span></>}
              </button>
            )}
            <span className="topbar-status" role="status">
              <i className={`status-dot ${device && !error ? "" : "off"}`} />
              {device ? (error ? "Reconnecting…" : "Computer connected") : "Disconnected"}
            </span>
            <button
              className="icon-button"
              title="Refresh connection" aria-label="Refresh connection"
              onClick={refreshDevice}
            >
              <RefreshCw size={17} />
            </button>
            <a className="icon-button workspace-refresh" href={reconnectUrl(location.href)}
              title="Reload Reach" aria-label="Reload Reach">
              <RotateCw size={17} />
            </a>
          </div>
        </header>
        <ComputerSwitcher
          peers={peers}
          active={peer.id}
          connections={connections}
          choose={choose}
          pair={() => setPairing(true)}
          waiting={waitingComputers}
          onWaiting={setWaitingSheet}
        />
        <main ref={mainScroll} key={peer?.id} className={`main-content page-${page}`}>
          <ScreenBoundary
            key={`${peer?.id}:${page}`}
            onHome={() => navigate("overview")}
          >
            {!device ? (
                <ConnectionStatus
                  error={loading ? "" : error}
                  needsApproval={!loading && connectionDenied}
                  onRetry={refreshDevice}
                  onConnect={() => setPairing(true)}
                  setup={ownerConnection.setup}
                  onSetupRetry={() => { ownerConnection.retry(); loadDevice(true); }}
                  diagnostics={<ConnectionReport peer={peer} toast={toast} />}
                />
            ) : device && peer && pageAccessible(page, features) ? (
              <>
                {onboarding && features.owner && page === "overview" && (
                  <OwnerSetupNotice expanded setup={ownerConnection.setup} onRetry={ownerConnection.retry} />
                )}
                {(!mobileOrder.includes(page) || ((page === "screen" || page === "invite") && pageAt.current > 1)) && (
                  <button className="workspace-back" aria-label="Back to previous view" onClick={goBack}>
                    <ChevronLeft size={18} />Back
                  </button>
                )}
                {page === "tools" && (
                  <ToolsPage
                    features={features}
                    pinned={pinned}
                    excludeTabs={mobileOrder}
                    onTogglePin={togglePin}
                    onNavigate={navigate}
                  />
                )}
                {page === "overview" && (
                  <PhonePrompts owner={features.owner} url={peer.url} peer={peer} device={device} />
                )}
                {page === "overview" && (
                  <HomeLive
                    work={work}
                    pinnedTools={
                      <PinnedTools features={features} pinned={pinned} exclude={mobileOrder} onNavigate={navigate} onTogglePin={togglePin} onMove={movePin} alive={{ settings: { waiting: connectionAction ? 1 : 0 } }} />
                    }
                    features={features}
                    device={device}
                    peer={peer}
                    active={peer.id}
                    connections={connections}
                    connection={connectionName(peer)}
                    appLink={
                      connectionWay(peer) === "browser" || connectionWay(peer) === "public"
                        ? tailscaleAppLink()
                        : undefined
                    }
                    chats={chats}
                    terminals={terminals}
                    openTerminal={(id) => {
                      setTerminalId(id);
                      navigate("terminal", { then: () => setTerminalSource("reach") });
                    }}
                    openMacTab={(id) => {
                      navigate("terminal", { then: () => setTerminalSource(`mac:${id}`) });
                    }}
                    pending={requests.filter((r) => deferred.includes(r.id))}
                    decide={(r, decision) => void decide(r, decision)}
                    navigate={navigate}
                    openChat={(id) => openChat({ agent: "codex", id })}
                    workflows={agentFeed.workflows || []}
                    onOpenWorkflow={features.owner && pageAccessible("sessions", features) ? (id = "all") => openTargetNow({ page: "sessions", workflow: id }) : undefined}
                    agentSessions={agentFeed.sessions || []}
                    macPrompts={agentFeed.macPrompts}
                    showOnScreen={showOnScreen}
                    openAgentSession={
                      pageAccessible("sessions", features)
                        ? (s) => openChat({ agent: s.agent, id: s.id })
                        : undefined
                    }
                    refreshSessions={refreshSessions}
                    toast={toast}
                  />
                )}
                {page === "files" && (
                  <Files
                    features={features}
                    peer={peer}
                    peers={peers}
                    device={device}
                    initialLocation={resumeFile.current || workspaces.current[peer.id]?.files}
                    resumePath={resumeFile.current?.path}
                    onPreviewFile={file => { recentFile.current = file; }}
                    onLocationChange={(files) => {
                      resumeFile.current = null;
                      const previous = workspaces.current[peer.id];
                      workspaces.current[peer.id] = {
                        ...(previous || {
                          page,
                          terminalId,
                          terminalSource,
                          chatId,
                        }),
                        files,
                      };
                    }}
                    onSession={session}
                    agentSessions={
                      chatPeer?.id === peer.id
                        ? agentFeed.sessions || []
                        : undefined
                    }
                    agentLogos={agentLogos}
                    openAgentSession={
                      pageAccessible("sessions", features)
                        ? (s) => openChat({ agent: s.agent, id: s.id })
                        : undefined
                    }
                    toast={toast}
                  />
                )}
                {page === "terminal" && (
                  <TerminalView
                    desktopTerminals={features.desktopTerminals}
                    source={terminalSource}
                    setSource={setTerminalSource}
                    peer={{ ...peer, platform: device.platform }}
                    sessions={terminals}
                    selected={terminalId}
                    onSelect={setTerminalId}
                    onNew={() => session("terminal")}
                    onRefresh={refreshSessions}
                    toast={toast}
                    onExit={goBack}
                    onOpenScreen={
                      features.screen ? () => navigate("screen", { detail: true }) : undefined
                    }
                    changes={live}
                    owner={pageAccessible("sessions", features)}
                  />
                )}
                {page === "sessions" && (
                  <EverythingChat
                    key={`${peer.id}:${chatHomeRevision}`}
                    peer={peer}
                    feed={agentFeed}
                    workflowTarget={workflowTarget}
                    onWorkflowTargetOpened={() => setWorkflowTarget(null)}
                    target={chatTarget}
                    onTargetOpened={() => setChatTarget(null)}
                    showOnScreen={showOnScreen}
                    onScreen={features.screen ? () => navigate("screen", { detail: true }) : undefined}
                    onApps={features.apps ? () => navigate("apps") : undefined}
                    onFiles={features.files ? () => navigate("files") : undefined}
                    // The All page covers every paired computer; a chat on
                    // another opens the way a notification from it does:
                    // that computer first, then the chat once it's connected.
                    computers={peers}
                    connections={connections}
                    onOpenOn={(computer, chat) => {
                      choose(computer.id, () =>
                        setLinkTarget({ page: "sessions", agent: chat.agent, id: chat.id, computer: computer.id }));
                    }}
                    // A shell block's play button: a Reach terminal in the
                    // chat's folder runs it, and opens so you see it run.
                    runCommand={
                      pageAccessible("terminal", features)
                        ? (cwd, command) =>
                            void post<{ id: string }>(peer, "/api/terminals", { ...(cwd ? { cwd } : {}), input: command })
                              .then((created) => {
                                setTerminalId(created.id);
                                setTerminalSource("reach");
                                navigate("terminal");
                              })
                              .catch((e) => toast((e as Error).message))
                        : undefined
                    }
                  />
                )}
                {page === "apps" && (
                  <Apps
                    peer={peer}
                    device={device}
                    toast={toast}
                    screen={
                      features.screen ? () => navigate("screen", { detail: true }) : undefined
                    }
                    changes={live}
                  />
                )}
                {page === "screen" && (
                  <Screen
                    onClose={goBack}
                    peer={peer}
                    device={device}
                    toast={toast}
                    onChanged={refreshDevice}
                    changes={live}
                    ask={
                      screenAsk
                        ? {
                            id: screenAsk.prompt.id,
                            kind: screenAsk.prompt.kind,
                            title: screenAsk.prompt.lines?.[0] || screenAsk.prompt.title,
                            bounds: screenAsk.prompt.bounds,
                            setting: screenAsk.prompt.setting,
                            open: (agentFeed.macPrompts || []).some((p) => p.id === screenAsk.prompt.id),
                          }
                        : null
                    }
                    onAskDone={() => {
                      const from = screenAsk?.from;
                      setScreenAsk(null);
                      if (from && from !== "screen") goBack();
                    }}
                    onAskPassword={(password) => sendMacPassword(peer, screenAsk!.prompt.id, password)}
                    onAskSetting={async () => {
                      const r = await openMacSetting(peer, screenAsk!.prompt.id);
                      return `Opened on your Mac: switch on ${r.app ? `“${r.app}”` : "it"} in ${r.opened}.`;
                    }}
                  />
                )}
                {page === "invite" &&
                  (!device.access ||
                    (device.access.scopes.includes("admin") &&
                      device.access.kind !== "guest")) && (
                    <PeopleHub key={`${peer.id}:${peer.url}:${peer.token}`} peer={peer} device={device} peers={peers} start={inviteStart} here={(connections[peer.id]?.devices || []).filter((d) => !d.self)} toast={toast} />
                  )}
                {page === "settings" && (
                  <SettingsPage
                    key={`${peer.id}:${peer.url}:${peer.token}`}
                    features={features}
                    peer={peer}
                    device={device}
                    connection={connections[peer.id]?.state}
                    connectionSetup={features.owner && <OwnerSetupNotice setup={ownerConnection.setup} onRetry={ownerConnection.retry} />}
                    toast={toast}
                    onChanged={refreshDevice}
                    invite={() => navigate("invite", { detail: true })}
                    forget={() => {
                      const next = peers.filter((p) => p.id !== peer.id);
                      savePeers(next);
                      setPeers(next);
                      setActive(next[0]?.id || "");
                    }}
                  />
                )}
              </>
            ) : null}
          </ScreenBoundary>
        </main>
        <MobileNav
          items={mobilePages.map((p) => ({
            id: p.id,
            label: p.name,
            icon: pageIcon(p, 20),
            badge: p.id === "sessions" ? agentsWaiting : 0,
          }))}
          current={page}
          onNavigate={navigate}
        />
      </div>
      {computerMenu && peer && (
        <ComputerMenu
          peers={peers}
          active={active}
          connections={connections}
          onChoose={choose}
          onAdd={() => {
            setComputerMenu(false);
            setPairing(true);
          }}
          waiting={waitingComputers}
          onWaiting={(computer) => {
            setComputerMenu(false);
            setWaitingSheet(computer);
          }}
          onClose={() => setComputerMenu(false)}
        />
      )}
      {waitingSheet && peer && (
        <WaitingComputerSheet
          computer={waitingSheet}
          here={peer}
          onClose={() => setWaitingSheet(null)}
        />
      )}
      {pairing && (
        <Modal
          title={connectionDenied ? "Connect again" : "Add a computer"}
          className="pair-sheet"
          onClose={() => setPairing(false)}
        >
          {isNative && (
            <button
              className="button primary full big scan-button"
              onClick={() => {
                setPairing(false);
                scan();
              }}
            >
              <ScanLine size={20} />
              Scan to connect
            </button>
          )}
          <p className="sheet-line sheet-hint">
            {connectionDenied ? "Request access again and approve it on your computer. Keep this Home Screen shortcut." : isNative
              ? "Or enter the address and code Reach shows on the computer."
              : "Run Reach on the other computer, then enter the link and code it shows."}
          </p>
          <PairForm onPaired={paired} initialUrl={error ? peer?.url : ""} />
        </Modal>
      )}
      {quickLaunch && peer && features.shortcuts && (
        <ScreenPopup title="Shortcuts" onClose={() => setQuickLaunch(false)}>
          <QuickLauncher
            peer={peer}
            onDone={(name) => {
              setQuickLaunch(false);
              toast(`${name} opened`);
            }}
          />
        </ScreenPopup>
      )}
      {authorizeSheet}
      {!pairLink &&
        features.agents &&
        requests
          .filter((r) => !deferred.includes(r.id))
          .slice(0, 1)
          .map((r) => (
            <AgentRequestSheet
              key={r.id}
              request={r}
              computer={peer?.name || "your computer"}
              decide={decide}
              later={() => setDeferred((d) => [...d, r.id])}
            />
          ))}
      {newSession &&
        peer &&
        device &&
        (newSession.kind === "terminal"
          ? features.terminal
          : features.codex) && (
          <NewSessionSheet
            kind={newSession.kind}
            initialPath={newSession.path}
            initialRoot={newSession.root}
            peer={peer}
            device={device}
            recent={[...terminals, ...chats]
              .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
              .map((s) => s.cwd)}
            close={() => setNewSession(null)}
            created={(s) => {
              if (currentPeerKey.current !== peerKey) return;
              if (newSession.kind === "terminal") {
                setTerminalId(s.id);
                setTerminalSource("reach");
                navigate("terminal");
              } else navigate("sessions");
              setNewSession(null);
              refreshSessions();
            }}
          />
        )}
      {notice && (
        <div className="toast" role="status">
          <Check size={17} />
          {notice}
        </div>
      )}
    </div>
    </NotificationCenter>
  );
}
const deviceLabel = () =>
  /Android/i.test(navigator.userAgent)
    ? "My Android"
    : /iPhone/i.test(navigator.userAgent)
      ? "My iPhone"
      : /iPad/i.test(navigator.userAgent)
        ? "My iPad"
        : "My browser";
async function pairWith(
  url: string,
  code: string,
  name: string,
): Promise<Peer> {
  const origin = normalizeUrl(url);
  const key = await ensureDeviceKey().catch(() => null);
  let response: Response;
  try {
    response = await fetch(origin + "/api/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code: code.replace(/\s/g, ""),
        name,
        ...(key ? { deviceKey: key.jwk } : {}),
      }),
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw Error(
      "Can’t reach this computer. Keep Reach running and your computer awake. Then open Reach's link again.",
    );
  }
  const r = await response.json();
  if (!response.ok) throw Error(r.error);
  return { ...r.device, url: origin, token: r.token };
}
function Welcome({
  onPaired,
  onScan,
}: {
  onPaired: (p: Peer) => void;
  onScan: () => void;
}) {
  return (
    <div className="welcome">
      <MascotIntro />
      <div className="welcome-brand">
        <Logo />
        <div className="welcome-controls">
          <span className="private-label">
            <ShieldCheck size={15} />
            Private by connection
          </span>
          <MotionToggle />
        </div>
      </div>
      <div className="welcome-stage">
        <div className="welcome-hero">
          <ReachScene className="welcome-device" />
          <div className="eyebrow">A LITTLE CONNECTION. A LOT CLOSER.</div>
          <h1>
            Leave your desk,
            <br />
            <span>keep your world.</span>
          </h1>
          <p>
            {isNative
              ? "Run Reach on your computer and scan the code it shows."
              : "Files, terminals, apps and AI sessions on your computer, from any device."}
          </p>
          {isNative && (
            <button className="button primary big scan-button" onClick={onScan}>
              <ScanLine size={21} />
              Scan to connect
            </button>
          )}
        </div>
        <div className="pair-card">
          <h2>Connect to your computer</h2>
          <p>A private connection, approved by you.</p>
          <PairForm onPaired={onPaired} compact={!isNative} />
        </div>
      </div>
      <footer>
        REACH <span>Your computer. Your files. Your work.</span>
      </footer>
    </div>
  );
}
function AuthorizeSheet({
  link,
  onPaired,
  onClose,
}: {
  link: PairLink;
  onPaired: (p: Peer) => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!link.code)
    return (
      <Modal
        title={`Connect to ${link.name}`}
        className="pair-sheet"
        onClose={onClose}
      >
        <PairForm initialUrl={link.url} onPaired={onPaired} />
      </Modal>
    );
  const connect = async () => {
    setBusy(true);
    setError("");
    try {
      onPaired(await pairWith(link.url, link.code, deviceLabel()));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  // What connecting gives this phone: three rows, then one Connect.
  return (
    <Modal
      title={`Connect to ${link.name}?`}
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <button
          className="button primary full"
          disabled={busy}
          onClick={() => void connect()}
        >
          {busy ? "Connecting…" : "Connect"}
        </button>
      }
    >
      <p className="sheet-line">
        <Link2 size={14} />
        <span>{new URL(link.url).hostname}</span>
      </p>
      <div className="gs-group grant-rows">
        <div className="gs-row">
          <Folder size={21} />
          <span className="gs-label">Files</span>
          <span className="gs-value">Browse, upload, download</span>
        </div>
        <div className="gs-row">
          <Terminal size={21} />
          <span className="gs-label">Terminals and Codex</span>
        </div>
        <div className="gs-row">
          <Monitor size={21} />
          <span className="gs-label">Apps</span>
          <span className="gs-value">Screen off unless enabled</span>
        </div>
      </div>
      <p className="sheet-note">
        Only connect to a computer you own or may use. Commands run with its
        account’s permissions.
      </p>
      <ErrorLine error={error} />
    </Modal>
  );
}
function AgentRequestSheet({
  request: r,
  computer,
  decide,
  later,
}: {
  request: AgentRequest;
  computer: string;
  decide: (r: AgentRequest, d: "approve" | "deny") => Promise<void>;
  later: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const act = async (d: "approve" | "deny") => {
    setBusy(true);
    await decide(r, d);
  };
  return (
    <div className="sheet-scrim">
      <div
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-label="Agent access request"
      >
        <div className="agent-badge">
          <Bot size={30} />
        </div>
        <div className="eyebrow">ACCESS REQUEST</div>
        <h2>
          {r.name} wants to use {computer}
        </h2>
        <div className="scope-chips">
          {r.scopes.map((s) => (
            <span
              key={s}
              className={`badge ${["exec", "terminal", "screen", "apps:drive"].includes(s) ? "warn" : "green"}`}
            >
              {scopeLabel(s)}
            </span>
          ))}
        </div>
        <p className="sheet-sub">
          {r.scopes.includes("apps:drive")
            ? "It will be able to use any app as you, Terminal included."
            : r.scopes.some((s) => ["exec", "terminal"].includes(s))
              ? "It will be able to run commands with your account’s permissions."
              : "It gets only the access listed above."}{" "}
          You can revoke it anytime in Settings.
        </p>
        <button
          className="button primary full big"
          disabled={busy}
          onClick={() => act("approve")}
        >
          <ShieldCheck size={19} />
          Authorize
        </button>
        <div className="button-row sheet-row">
          <button
            className="button secondary"
            disabled={busy}
            onClick={() => act("deny")}
          >
            Deny
          </button>
          <button className="button ghost" disabled={busy} onClick={later}>
            Decide later
          </button>
        </div>
      </div>
    </div>
  );
}
function PairForm(props: {
  onPaired: (p: Peer) => void;
  initialUrl?: string;
  compact?: boolean;
}) {
  return (
    <ConnectForm
      initialUrl={props.initialUrl}
      onPaired={props.onPaired}
      name={deviceLabel()}
      legacy={(url, command) => <LegacyPairForm {...props} initialUrl={url} command={command} />}
    />
  );
}
function LegacyPairForm({
  onPaired,
  initialUrl,
  compact = false,
  command,
}: {
  onPaired: (p: Peer) => void;
  initialUrl?: string;
  compact?: boolean;
  command?: string;
}) {
  const [url, setUrl] = useState(
      initialUrl || (isNative ? "" : homeOrigin()),
    ),
    [code, setCode] = useState(""),
    [name, setName] = useState(deviceLabel),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError("");
        try {
          onPaired(await pairWith(url, code, name));
        } catch (e) {
          setError((e as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      {!compact && (
        <label>
          Computer address
          <input
            required
            type="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://your-computer.tailnet.ts.net:8443"
          />
        </label>
      )}
      <label>
        Pairing code
        <input
          className="pair-code"
          required
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder="0000 0000"
          value={code}
          onChange={(e) =>
            setCode(e.target.value.replace(/[^\d ]/g, "").slice(0, 9))
          }
        />
      </label>
      {!compact && (
        <label>
          Name this connection
          <input
            required
            value={name}
            maxLength={80}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
      )}
      <ErrorLine error={error} />
      <button className="button primary full" disabled={busy}>
        {busy ? (
          "Connecting…"
        ) : (
          <>
            <Link2 size={17} />
            Connect computer
          </>
        )}
      </button>
      <p className="form-note">
        <ShieldCheck size={14} />
        {/* A fresh code the way every Reach gives one (local mode, a
            Windows PC that can't hold its keyed route, the approval page's
            fallback), said as that computer runs Reach. */}
        Codes work once and expire after 10 minutes. For a fresh one, run{" "}
        {command || "reach"} pair on your computer.
      </p>
    </form>
  );
}
export function SettingsPage({
  features,
  invite,
  peer,
  device,
  connection,
  connectionSetup,
  toast,
  forget,
  onChanged,
}: {
  peer: Peer;
  device: Device;
  // This computer's live link to the phone (useFleetConnections).
  connection?: FleetConnection["state"];
  connectionSetup?: import("react").ReactNode;
  toast: (s: string) => void;
  forget: () => void;
  invite: () => void;
  features: WorkspaceCapabilities;
  onChanged: () => void;
}) {
  const toggleScreen = async () => {
    try {
      await post(peer, "/api/settings", {
        screen: !device.capabilities.screen,
      });
      onChanged();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const [details, setDetails] = useState(false);
  const [theme, , toggleTheme] = useTheme();
  const status = useConnectionStatus(peer, connection);
  const owner = !device.access || (device.access.scopes.includes("admin") && device.access.kind !== "guest");
  return (
    // As ChatGPT lays out its settings: who it is on top, then short
    // grouped lists (a line icon, a name, a value, a chevron). Reach's own
    // dark green and its mascot.
    <div className="settings-workspace gs">
      <header className="gs-head">
        <span className="gs-mascot" aria-hidden="true">
          <BrandCourier active />
        </span>
        <h1>{device.name}</h1>
        <p>
          <span className={`status-text ${status.tone === "off" ? "" : "on"}`}>
            {status.tone === "off" ? status.label : status.tone === "waiting" ? "Connecting…" : "Online"}
          </span>
          <span>{platform(device.platform)}</span>
        </p>
      </header>

      {/* How this phone reaches it, in a word and a dot. Reach picks the
          route by itself (docs/CONNECTION_POLICY.md); nothing to choose. */}
      <div className="gs-group gs-first">
        <div className="gs-row connection-row">
          <Wifi size={21} />
          <span className="gs-label">Connection</span>
          <span className={`gs-value conn-status ${status.tone}`} role="status">
            {status.label}
          </span>
        </div>
        {connectionSetup}
      </div>

      <h2 className="gs-title">This computer</h2>
      <div className="gs-group">
        {features.screenSetup && (
          <div className="gs-row">
            <MonitorPlay size={21} />
            <span className="gs-label">Screen viewing</span>
            <button
              role="switch"
              aria-checked={device.capabilities.screen}
              aria-label="Screen viewing"
              className={`switch ${device.capabilities.screen ? "on" : ""}`}
              onClick={toggleScreen}
            >
              <span />
            </button>
          </div>
        )}
        <button className="gs-row" onClick={() => setDetails(true)}>
          <Folder size={21} />
          <span className="gs-label">Shared folders</span>
          <span className="gs-value">{device.roots.length}</span>
          <ChevronRight className="gs-chevron" size={18} />
        </button>
      </div>

      <h2 className="gs-title">Appearance</h2>
      <div className="gs-group">
        <button className="gs-row" onClick={toggleTheme}>
          {theme === "dark" ? <Sun size={21} /> : <Moon size={21} />}
          <span className="gs-label">Theme</span>
          <span className="gs-value">{theme === "dark" ? "Dark" : "Light"}</span>
        </button>
      </div>

      {/* What Reach drives here, behind or too old: Update (KeepInSync.tsx). */}
      <KeepInSync peer={peer} owner={owner} />

      {/* Who can use this computer: one place (PeopleHub.tsx), the owner's. */}
      {owner && (
        <>
          <h2 className="gs-title">Access</h2>
          <div className="gs-group">
            <button className="gs-row" onClick={invite}>
              <UsersRound size={21} />
              <span className="gs-label">Agents &amp; people</span>
              <ChevronRight className="gs-chevron" size={18} />
            </button>
          </div>
        </>
      )}

      <FaceIdSettings peer={peer} />
      {/* Notifications live in the bell's panel only: nothing about them here. */}

      {/* Reach itself: its version and updates, and what to send with a bug. */}
      <h2 className="gs-title">About</h2>
      <div className="gs-group">
        <InterfaceUpdates peer={peer} owner={owner} />
        <ConnectionReport peer={peer} toast={toast} />
      </div>

      <div className="gs-group gs-end">
        <button className="gs-row gs-danger" onClick={forget}>
          <LogOut size={21} />
          <span className="gs-label">Forget this computer</span>
        </button>
      </div>

      {details && (
        <ScreenPopup title="This computer" className="gs-sheet" onClose={() => setDetails(false)}>
          <div className="gs-group">
            <div className="gs-row">
              <span className="gs-label">Name</span>
              <span className="gs-value">{device.name}</span>
            </div>
            <div className="gs-row">
              <span className="gs-label">System</span>
              <span className="gs-value">
                {platform(device.platform)} · {device.arch}
              </span>
            </div>
            <div className="gs-row">
              <span className="gs-label">Address</span>
              <span className="gs-value">{new URL(peer.url).host}</span>
            </div>
          </div>
          <h2 className="gs-title">Shared folders</h2>
          <div className="gs-group">
            {device.roots.map((r) => (
              <div className="gs-row" key={r.id}>
                <Folder size={21} />
                <span className="gs-label gs-path">{r.path}</span>
              </div>
            ))}
          </div>
          <p className="gs-foot">
            Files are limited to these folders. Terminals run as your computer
            account.
          </p>
        </ScreenPopup>
      )}
    </div>
  );
}
