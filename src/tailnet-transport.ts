// When a phone has no Tailscale app, Reach's page carries its own Tailscale
// node (tailnet/main.go, compiled to WebAssembly). This routes the app's
// requests and WebSockets for tailnet addresses through it, so the rest of
// the app keeps using plain fetch and WebSocket unchanged.

import { nativeBrowser, nativeBrowserFetch } from "./native-browser";

type GoHead = {
  status: number;
  statusText: string;
  headers: string[];
  read(): Promise<Uint8Array | null>;
  cancel(): void;
};
type GoSocket = {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  buffered(): number;
};
export type TailnetStatus = {
  self: { state: string; dnsName?: string; login?: string };
  peers: { dnsName: string; online: boolean }[];
};
export type TailnetNode = {
  start(cb: {
    state(s: string): void;
    authURL(url: string): void;
    error?(kind: string): void;
  }): void;
  login(): void;
  logout(): void;
  status(): TailnetStatus;
  wake(trigger?: WakeTrigger): void;
  fetch(request: {
    url: string;
    method: string;
    headers: string[];
    body: Uint8Array | null;
    redirect: RequestRedirect;
  }): { response: Promise<GoHead>; abort(): void };
  websocket(
    url: string,
    cb: {
      protocols: string[];
      open(protocol: string): void;
      message(data: string | Uint8Array): void;
      close(code: number, reason: string, clean: boolean): void;
    },
  ): GoSocket;
};

export type PrivateWay = "native" | "browser" | "funnel";
type PrivatePeer = { url: string; token: string; transport?: string };
type FunnelHandler = { fetch: typeof fetch; Socket: typeof WebSocket };
let active: { node: TailnetNode; routed: (url: URL) => boolean } | null = null;
let funnel: FunnelHandler | null = null;
let way: PrivateWay = "native";
const credentials = new Map<string, { origin: string; way: PrivateWay }>();
let installed = false;
export const tailnetBrowser = () => !!active && way === "browser";
export const funnelBrowser = () => !!funnel && way === "funnel";
export const tailnetNode = () => active?.node;
export const privateWay = () => way;

const sameDeviceHost = (aOrigin: string, bOrigin: string) => {
  try {
    const a = new URL(aOrigin);
    const b = new URL(bOrigin);
    return (
      a.protocol === "https:" &&
      b.protocol === "https:" &&
      a.hostname.toLowerCase() === b.hostname.toLowerCase() &&
      a.hostname.endsWith(".ts.net")
    );
  } catch {
    return false;
  }
};

// A request already in progress may retain its old Peer after a handoff. Its
// device-bound credential must stay on that device's original transport, except
// when unified native <-> funnel device credentials switch on the same computer.
export function bindPrivatePeer(peer: PrivatePeer, route: PrivateWay) {
  if (peer.transport === "funnel" || !peer.token) return;
  const origin = new URL(peer.url).origin;
  const old = credentials.get(peer.token);
  if (old) {
    const browserInvolved = old.way === "browser" || route === "browser";
    if (browserInvolved ? old.origin !== origin || old.way !== route : !sameDeviceHost(old.origin, origin))
      throw Error("This credential belongs to another private connection.");
  }
  credentials.set(peer.token, { origin, way: route });
}
export const privatePeerWay = (peer: PrivatePeer) => credentials.get(peer.token)?.way;
export function peerUsesBrowserTailnet(peer: PrivatePeer) {
  if (peer.transport === "funnel") return false;
  const route = privatePeerWay(peer) || way;
  return route === "browser" || route === "funnel";
}
export const nativeTailnetFetch = nativeBrowserFetch;
export function usePrivateWay(next: PrivateWay) {
  if (next === "browser" && !active) throw Error("The browser's private connection is not ready.");
  if (next === "funnel" && !funnel) throw Error("The public link connection is not ready.");
  way = next;
}

// Tailnet names (*.ts.net under this tailnet) and Tailscale's 100.64.0.0/10.
export function tailnetRouter(suffix: string) {
  const tail = `.${suffix.toLowerCase().replace(/^\.+|\.+$/g, "")}`;
  return (url: URL) => {
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (host.endsWith(tail)) return true;
    const m = /^100\.(\d+)\.\d+\.\d+$/.exec(host);
    return !!m && Number(m[1]) >= 64 && Number(m[1]) <= 127;
  };
}

const abortError = (signal: AbortSignal) =>
  signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
// Errors thrown by app handlers must not unwind into Go and kill a
// connection: report them like an uncaught error instead.
const safely = (f: () => void) => {
  try {
    f();
  } catch (e) {
    (globalThis.reportError ?? console.error)(e);
  }
};

export async function tailnetFetch(
  node: TailnetNode,
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const request = new Request(input, init);
  const signal = request.signal;
  if (signal.aborted) throw abortError(signal);
  const body = ["GET", "HEAD"].includes(request.method)
    ? null
    : new Uint8Array(await request.arrayBuffer());
  // Body preparation can outlast cancellation; never dispatch that write.
  if (signal.aborted) throw abortError(signal);
  const headers: string[] = [];
  request.headers.forEach((value, key) => headers.push(key, value));
  const call = node.fetch({
    url: request.url,
    method: request.method,
    headers,
    body: body?.byteLength ? body : null,
    redirect: request.redirect,
  });
  let head: GoHead | null = null;
  let cancelledHead: GoHead | null = null;
  let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let finished = false;
  let stopWaiting: (e: unknown) => void = () => {};
  const cancelHead = (value: GoHead) => {
    if (cancelledHead === value) return;
    cancelledHead = value;
    value.cancel();
  };
  const done = () => {
    finished = true;
    signal.removeEventListener("abort", onAbort);
  };
  const onAbort = () => {
    const reason = abortError(signal);
    try {
      call.abort();
      if (head) cancelHead(head);
    } finally {
      stopWaiting(reason);
      // The Go relay may itself be suspended. Settle the browser's body
      // now instead of waiting for its pending read/cancel to return.
      if (bodyController && !finished) {
        bodyController.error(reason);
        done();
      }
    }
  };
  signal.addEventListener("abort", onAbort, { once: true });
  // A late answer to an aborted request is let go of right away.
  void call.response.then(
    (h) => signal.aborted && cancelHead(h),
    () => {},
  );
  try {
    head = await new Promise<GoHead>((resolve, reject) => {
      stopWaiting = reject;
      call.response.then(resolve, reject);
    });
  } catch {
    done();
    if (signal.aborted) throw abortError(signal);
    throw new TypeError("Failed to fetch");
  }
  const got = head;
  if (signal.aborted) {
    cancelHead(got);
    done();
    throw abortError(signal);
  }
  const empty =
    request.method === "HEAD" || [101, 204, 205, 304].includes(got.status);
  if (got.status < 200 || got.status > 599) {
    cancelHead(got);
    done();
    throw new TypeError("Failed to fetch");
  }
  const responseHeaders = new Headers();
  for (let i = 0; i + 1 < got.headers.length; i += 2)
    responseHeaders.append(got.headers[i], got.headers[i + 1]);
  let stream: ReadableStream<Uint8Array> | null = null;
  if (empty) {
    cancelHead(got);
    done();
  } else
    stream = new ReadableStream<Uint8Array>({
      start(controller) { bodyController = controller; },
      async pull(controller) {
        try {
          const chunk = await got.read();
          if (finished) return;
          if (chunk) controller.enqueue(chunk);
          else {
            done();
            controller.close();
          }
        } catch {
          if (finished) return;
          done();
          controller.error(
            signal.aborted
              ? abortError(signal)
              : new TypeError("network error"),
          );
        }
      },
      cancel() {
        cancelHead(got);
        done();
      },
    });
  const response = new Response(stream, {
    status: got.status,
    statusText: got.statusText,
    headers: responseHeaders,
  });
  Object.defineProperty(response, "url", { value: request.url });
  return response;
}

const STATES = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 } as const;

// Behaves like the browser's WebSocket for the parts Reach uses: readyState,
// binaryType, on* handlers and listeners, bufferedAmount, close codes.
export class TailnetSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readyState: number = STATES.CONNECTING;
  binaryType: BinaryType = "blob";
  protocol = "";
  extensions = "";
  readonly url: string;
  onopen: ((ev: Event) => unknown) | null = null;
  onmessage: ((ev: MessageEvent) => unknown) | null = null;
  onerror: ((ev: Event) => unknown) | null = null;
  onclose: ((ev: CloseEvent) => unknown) | null = null;
  private socket: GoSocket;
  private ordered: Promise<void> | null = null;
  constructor(
    node: TailnetNode,
    url: string | URL,
    protocols?: string | string[],
  ) {
    super();
    this.url = new URL(url).href;
    for (const type of ["open", "message", "error", "close"] as const)
      this.addEventListener(type, (e) => {
        const handler = this[`on${type}`] as ((ev: Event) => unknown) | null;
        safely(() => handler?.call(this, e));
      });
    this.socket = node.websocket(this.url, {
      protocols: protocols ? [protocols].flat() : [],
      open: (protocol) => {
        if (this.readyState !== STATES.CONNECTING) return;
        this.readyState = STATES.OPEN;
        this.protocol = protocol;
        this.emit(new Event("open"));
      },
      message: (data) => {
        if (this.readyState !== STATES.OPEN) return;
        const payload =
          typeof data === "string"
            ? data
            : this.binaryType === "arraybuffer"
              ? (data.buffer as ArrayBuffer)
              : new Blob([data as Uint8Array<ArrayBuffer>]);
        this.emit(new MessageEvent("message", { data: payload }));
      },
      close: (code, reason, clean) => {
        if (this.readyState === STATES.CLOSED) return;
        this.readyState = STATES.CLOSED;
        if (!clean) this.emit(new Event("error"));
        // Node 22 exposes WebSocket but not CloseEvent. The CLI shares this
        // transport; preserve the browser event shape there as well.
        const event =
          typeof CloseEvent === "function"
            ? new CloseEvent("close", { code, reason, wasClean: clean })
            : Object.assign(new Event("close"), {
                code,
                reason,
                wasClean: clean,
              });
        this.emit(event);
      },
    });
  }
  get bufferedAmount() {
    return this.socket.buffered();
  }
  // dispatchEvent never throws: listener errors are reported by the browser.
  private emit(event: Event) {
    this.dispatchEvent(event);
  }
  send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
    if (this.readyState === STATES.CONNECTING)
      throw new DOMException("Still in CONNECTING state.", "InvalidStateError");
    if (this.readyState !== STATES.OPEN) return;
    const deliver = (value: string | Uint8Array) => this.socket.send(value);
    // A Blob is read asynchronously; anything sent after it waits its turn.
    if (data instanceof Blob || this.ordered) {
      const previous = this.ordered || Promise.resolve();
      const next = previous.then(async () =>
        deliver(
          data instanceof Blob
            ? new Uint8Array(await data.arrayBuffer())
            : typeof data === "string"
              ? data
              : bytesOf(data),
        ),
      );
      this.ordered = next;
      void next.finally(() => {
        if (this.ordered === next) this.ordered = null;
      });
      return;
    }
    deliver(typeof data === "string" ? data : bytesOf(data));
  }
  close(code?: number, reason?: string) {
    if (this.readyState >= STATES.CLOSING) return;
    this.readyState = STATES.CLOSING;
    this.socket.close(code ?? 1000, reason ?? "");
  }
}
const bytesOf = (data: ArrayBufferLike | ArrayBufferView) =>
  ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data);

// Reach's own requests, as opposed to the page's files.
const PRIVATE_PATH = /^\/(?:api|ws|download)\//;
// From here on, fetch and WebSocket to tailnet addresses use the page's node.
// The page's own files stay native: they loaded without the tailnet and are
// faster without the relay. Reach itself answers at this same address too
// (one address: Reach for your devices, this page for the internet), so its
// API and WebSockets here go through the node.
// Waking the relay is SetNetworkUp(false) then (true): it drops every open
// connection through the node. On one return from the lock screen start.ts,
// owner-connection.ts, app-watch.ts and browser-node.ts each ask for it, so a
// relay that had just come back was torn down again and again, which is what
// a frozen phone looked like (bug bash, Dec 6). The node answers the first
// ask of a moment and lets the others go by while it recovers.
//
// What asked matters: a return from the lock screen and a changed network are
// two different reasons to repair, and the second must still be heard while
// the first is settling (a phone that comes back and then joins Wi-Fi). So the
// quiet moment is kept per reason, and only repeats of the same reason go by.
export const WAKE_QUIET_MS = 2000;
export type WakeTrigger = "return" | "network";
const debounced = new WeakSet<TailnetNode>();
export function debounceWake(node: TailnetNode, now: () => number = Date.now) {
  if (!node || typeof node.wake !== "function" || debounced.has(node)) return node;
  debounced.add(node);
  const original = node.wake.bind(node);
  const lastAt = new Map<string, number>();
  node.wake = (trigger: WakeTrigger = "return") => {
    const at = now();
    if (at - (lastAt.get(trigger) ?? Number.NEGATIVE_INFINITY) < WAKE_QUIET_MS) return;
    lastAt.set(trigger, at);
    original(trigger);
  };
  return node;
}

export function installTailnet(node: TailnetNode, tailnetSuffix: string, route: PrivateWay = "browser") {
  debounceWake(node);
  const viaTailnet = tailnetRouter(tailnetSuffix);
  const routed = (url: URL) =>
    viaTailnet(url) &&
    (url.origin !== new URL(location.href).origin ||
      PRIVATE_PATH.test(url.pathname));
  active = { node, routed };
  way = route;
  installPrivateRouting();
}

export function installFunnelTransport(handler: FunnelHandler, route: PrivateWay = "funnel") {
  funnel = handler;
  way = route;
  installPrivateRouting();
}

export function installPrivateRouting() {
  if (installed) return;
  installed = true;
  const { fetch: nativeFetch, Socket: NativeSocket } = nativeBrowser();
  const routed = (url: URL) => active?.routed(url) ||
    (url.hostname.endsWith(".ts.net") && PRIVATE_PATH.test(url.pathname));
  const credentialRoute = (token: string, url: URL, fallback: PrivateWay) => {
    const old = credentials.get(token);
    if (old) {
      if (old.way === "browser") {
        if (old.origin !== url.origin) throw Error("This credential belongs to another computer address.");
        return "browser";
      }
      if (!sameDeviceHost(old.origin, url.origin) && old.origin !== url.origin)
        throw Error("This credential belongs to another computer address.");
      if (fallback === "native" || fallback === "funnel") {
        if (old.way !== fallback || old.origin !== url.origin)
          credentials.set(token, { origin: url.origin, way: fallback });
        return fallback;
      }
      return old.way;
    }
    bindPrivatePeer({ url: url.origin, token }, fallback);
    return fallback;
  };
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      input instanceof Request ? input.url : String(input),
      location.href,
    );
    if (!routed(url)) return nativeFetch(input, init);
    const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
    const token = /^Bearer (.+)$/.exec(headers.get("Authorization") || "")?.[1];
    const route = token ? credentialRoute(token, url, way) : way;
    if (route === "native") return nativeFetch(input, init);
    if (route === "funnel") {
      if (!funnel) return Promise.reject(new TypeError("The public link connection is unavailable."));
      return funnel.fetch(input instanceof Request ? input : url.href, init);
    }
    if (!active) return Promise.reject(new TypeError("The browser's private connection is unavailable."));
    return tailnetFetch(active.node, input instanceof Request ? input : url.href, init);
  };
  const Socket = function (url: string | URL, protocols?: string | string[]) {
    const target = new URL(url, location.href);
    if (!routed(target)) return new NativeSocket(url, protocols);
    const route = way;
    const socket = route === "funnel" && funnel
      ? new funnel.Socket(target, protocols)
      : route === "browser" && active
        ? new TailnetSocket(active.node, target, protocols)
        : new NativeSocket(url, protocols);
    const send = socket.send?.bind(socket);
    if (send) socket.send = (data: Parameters<WebSocket["send"]>[0]) => {
      if (typeof data === "string") {
        let auth;
        try { auth = JSON.parse(data); } catch { /* Stream payload, not authentication. */ }
        if (auth?.type === "auth" && typeof auth.token === "string") {
          // WebSockets open before their first auth frame. A stale callback
          // may have created this socket just as the active route changed.
          // Close it without ever sending the other device's credential.
          const http = new URL(target);
          http.protocol = http.protocol === "wss:" ? "https:" : "http:";
          try {
            if (credentialRoute(auth.token, http, route) !== route) {
              socket.close(4000, "Private connection changed");
              return;
            }
          } catch {
            socket.close(4000, "Private connection changed");
            return;
          }
        }
      }
      send(data);
    };
    return socket;
  } as unknown as typeof WebSocket;
  Object.assign(Socket, STATES);
  window.WebSocket = Socket;
}
