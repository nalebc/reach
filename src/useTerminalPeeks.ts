import { useEffect, useState } from "react";
import { onAppResume } from "./page-visible";
import type { Peer, Session } from "./api";
import { terminalPreview } from "./terminal-preview";

// Last lines (null while a full-screen program runs) and when output last arrived.
export type Peek = { lines: string[] | null; at: number };
type Peeks = Record<string, Peek>;

// Live last lines of each running Reach terminal, streamed over the same
// connection the terminal page uses. No polling; updates as output arrives.
export function useTerminalPeeks(peer: Peer, sessions: Session[], limit = 6) {
  const [peeks, setPeeks] = useState<Peeks>({});
  const ids = sessions
    .filter((s) => s.status === "running")
    .slice(0, limit)
    .map((s) => s.id);
  const key = ids.join(",");
  useEffect(() => {
    if (!ids.length) return;
    const buffers: Record<string, string> = {};
    const arrived: Record<string, number> = {};
    const sockets = new Set<WebSocket>();
    // Batch bursts of output into at most ~8 updates a second.
    let pending: ReturnType<typeof setTimeout> | undefined;
    const publish = () => {
      pending = undefined;
      setPeeks((current) => {
        const next = { ...current };
        for (const id of ids)
          next[id] = {
            lines: terminalPreview(buffers[id] || ""),
            at: arrived[id] || 0,
          };
        return next;
      });
    };
    const schedule = () => {
      pending ??= setTimeout(publish, 120);
    };
    let stopped = false;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const misses: Record<string, number> = {};
    const revoked = new Set<string>();
    const retries = new Map<string, () => void>();
    const probes = new Map<string, (suspended: boolean) => void>();
    const live: Record<string, WebSocket | undefined> = {};
    // One place to wait in, so a retry never outlives its mount and the
    // waiting list never grows for the life of the page.
    const after = (ms: number, run: () => void) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (!stopped) run();
      }, ms);
      timers.add(timer);
      return () => { clearTimeout(timer); timers.delete(timer); };
    };
    const watch = (id: string) => {
      retries.get(id)?.();
      retries.delete(id);
      const url = new URL("/ws/terminal", peer.url);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(url);
      sockets.add(ws);
      live[id] = ws;
      let heartbeat = false;
      let snapshot = false;
      let cancelProbe: (() => void) | undefined;
      const current = () => !stopped && live[id] === ws;
      const replace = () => {
        cancelProbe?.();
        cancelProbe = undefined;
        if (!current() || document.hidden) return;
        delete live[id];
        sockets.delete(ws);
        ws.close();
        watch(id);
      };
      probes.set(id, suspended => {
        if (!current()) return;
        if (!snapshot || !heartbeat) {
          if (suspended || (!snapshot && !cancelProbe)) replace();
          return;
        }
        if (cancelProbe) return;
        cancelProbe = after(3500, replace);
        try { ws.send(JSON.stringify({ type: "ping" })); }
        catch { replace(); }
      });
      cancelProbe = after(12000, replace);
      ws.onopen = () => {
        if (!current()) return;
        ws.send(JSON.stringify({ type: "auth", token: peer.token, sessionId: id }));
      };
      ws.onmessage = (event) => {
        if (!current()) return;
        let message;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        if (message.type === "snapshot" || message.type === "data" || message.type === "pong") {
          cancelProbe?.();
          cancelProbe = undefined;
          misses[id] = 0;
        }
        if (message.type === "snapshot") {
          snapshot = true;
          heartbeat = message.heartbeat === true;
          buffers[id] = String(message.data);
        } else if (message.type === "data") {
          buffers[id] = ((buffers[id] || "") + message.data).slice(-16000);
          arrived[id] = Date.now();
        } else return;
        schedule();
      };
      // Reconnect after a dropped connection (Wi-Fi change, phone sleep).
      ws.onclose = (event) => {
        sockets.delete(ws);
        if (!current()) return;
        cancelProbe?.();
        probes.delete(id);
        delete live[id];
        if (event.code === 4001) { revoked.add(id); return; }
        // Back off up to 30 s, and wait for the page to be visible again.
        const n = misses[id] || 0;
        misses[id] = n + 1;
        const delay = Math.min(30000, 2000 * 2 ** n);
        const retry = () => {
          if (live[id] || revoked.has(id)) return;
          if (document.hidden) retries.set(id, after(5000, retry));
          else watch(id);
        };
        retries.set(id, after(delay, retry));
      };
    };
    ids.forEach(watch);
    // Back from a locked phone or another app, the previews are the oldest
    // thing on Home. Waiting out a backoff of up to 30 s read as frozen, so
    // a return starts every dropped preview again at once.
    const wake = (suspended: boolean) => {
      if (stopped || document.hidden) return;
      for (const id of ids) {
        if (revoked.has(id)) continue;
        const open = live[id];
        if (open && open.readyState <= WebSocket.OPEN) {
          probes.get(id)?.(suspended);
          continue;
        }
        misses[id] = 0;
        watch(id);
      }
    };
    const stopResume = onAppResume(wake);
    const online = () => wake(false);
    window.addEventListener("online", online);
    return () => {
      stopped = true;
      stopResume();
      window.removeEventListener("online", online);
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      clearTimeout(pending);
      for (const ws of sockets) ws.close();
    };
  }, [peer.url, peer.token, key]);
  return peeks;
}
