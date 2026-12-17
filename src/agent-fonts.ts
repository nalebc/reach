import { abortable } from "./abortable";
import { useEffect } from "react";
import { request, type Peer } from "./api";

// The Claude app's typefaces (Anthropic Sans and Serif), which the computer
// reads from its Claude app (server/agent-sessions/fonts.mjs). Loaded once per
// computer, the first time a Claude screen shows; agent-session.css names them
// first, so Claude's chats change over as soon as they arrive. Without them the
// phone's own serif and sans stand in.
const loading = new Map<string, Promise<void>>();

export function loadClaudeFonts(peer: Peer, fonts: FontFaceSet | undefined = document.fonts) {
  if (typeof FontFace === "undefined" || !fonts) return Promise.resolve();
  let pending = loading.get(peer.url);
  if (!pending) {
    pending = (async () => {
      const { version, fonts: families } = await request<{ version: string; fonts: string[] }>(
        peer,
        "/api/sessions/fonts",
      );
      await Promise.all(
        families.map(async (family) => {
          const signal = AbortSignal.timeout(30000);
          const response = await abortable(fetch(`${peer.url}/api/sessions/fonts/${encodeURIComponent(family)}?v=${version}`, {
            headers: { Authorization: `Bearer ${peer.token}` },
            redirect: "error",
            signal,
          }), signal);
          if (!response.ok) throw Error("Font unavailable");
          const face = new FontFace(family, await abortable(response.arrayBuffer(), signal), { weight: "300 800", display: "swap" });
          fonts.add(await abortable(face.load(), signal));
        }),
      );
    })().catch(() => {
      // Try again next time a Claude screen opens.
      loading.delete(peer.url);
    });
    loading.set(peer.url, pending);
  }
  return pending;
}

export function useClaudeFonts(peer: Peer | null | undefined, on: boolean) {
  useEffect(() => {
    if (peer && on) void loadClaudeFonts(peer);
  }, [peer?.url, peer?.token, on]);
}
