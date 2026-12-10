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
    const live: Record<string, WebSocket | undefined> = {};
    // One place to wait in, so a retry never outlives its mount and the
    // waiting list never grows for the life of the page.
    const after = (ms: number, run: () => void) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (!stopped) run();
      }, ms);
      timers.add(timer);
    };
    const watch = (id: string) => {
      const url = new URL("/ws/terminal", peer.url);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(url);
      sockets.add(ws);
      live[id] = ws;
      ws.onopen = () => {
        misses[id] = 0;
        ws.send(JSON.stringify({ type: "auth", token: peer.token, sessionId: id }));
      };
      ws.onmessage = (event) => {
        let message;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        if (message.type === "snapshot") buffers[id] = String(message.data);
        else if (message.type === "data") {
          buffers[id] = ((buffers[id] || "") + message.data).slice(-16000);
          arrived[id] = Date.now();
        } else return;
        schedule();
      };
      // Reconnect after a dropped connection (Wi-Fi change, phone sleep).
      ws.onclose = (event) => {
        sockets.delete(ws);
        if (live[id] === ws) live[id] = undefined;
        if (stopped || event.code === 4001) return;
        // Back off up to 30 s, and wait for the page to be visible again.
        const n = misses[id] || 0;
        misses[id] = n + 1;
        const delay = Math.min(30000, 2000 * 2 ** n);
        const retry = () => {
          if (document.hidden) after(5000, retry);
          else watch(id);
        };
        after(delay, retry);
      };
    };
    ids.forEach(watch);
    // Back from a locked phone or another app, the previews are the oldest
    // thing on Home. Waiting out a backoff of up to 30 s read as frozen, so
    // a return starts every dropped preview again at once.
    const stopResume = onAppResume(() => {
      if (stopped || document.hidden) return;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const id of ids) {
        const open = live[id];
        if (open && open.readyState <= WebSocket.OPEN) continue;
        misses[id] = 0;
        watch(id);
      }
    });
    return () => {
      stopped = true;
      stopResume();
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      clearTimeout(pending);
      for (const ws of sockets) ws.close();
    };
  }, [peer.url, peer.token, key]);
  return peeks;
}
