import { reachOwnWindow, type useMacTabs } from "./HomeStories";
import { useMemo, useState } from "react";
import { ArrowRight, ChevronRight, SquareTerminal } from "lucide-react";
import type { Session } from "./api";
import { AgentLogo, type AgentLogos } from "./agent-logos";
import { agentLabel, projectName, type AgentSession } from "./agent-sessions";
import { ago, needsYou, plainLine } from "./ChatList";
import { openWorkspaceSearch } from "./WorkspaceSearch";

type RecentFilter = "all" | "chats" | "terminals";

type RecentEntry = {
  key: string;
  kind: "chat" | "terminal";
  title: string;
  subtitle: string;
  agent?: string;
  status: "waiting" | "running" | "idle";
  updatedAt: number;
  open: () => void;
};

export default function RecentWorkPanel({
  agentSessions = [],
  terminals = [],
  desktop, computer, openMacTab,
  logos,
  openAgentSession,
  openTerminal,
}: {
  agentSessions?: AgentSession[];
  terminals?: Session[];
  desktop: ReturnType<typeof useMacTabs>;
  computer: string;
  openMacTab?: (id: string) => void;
  logos: AgentLogos;
  openAgentSession?: (session: AgentSession) => void;
  openTerminal?: (id: string) => void;
}) {
  const [filter, setFilter] = useState<RecentFilter>("all");

  const entries = useMemo<RecentEntry[]>(() => {
    const out: RecentEntry[] = [];
    if (openAgentSession) {
      for (const s of agentSessions) {
        if (s.archived) continue;
        const folder = s.cwd ? projectName(s.cwd) : "";
        const status = needsYou(s)
          ? "waiting"
          : s.status === "running"
            ? "running"
            : "idle";
        out.push({
          key: `chat:${s.agent}:${s.id}`,
          kind: "chat",
          title: plainLine(s.title || "") || "Untitled chat",
          subtitle: [agentLabel(s.agent), folder].filter(Boolean).join(" · "),
          agent: s.agent,
          status,
          updatedAt: s.updatedAt || 0,
          open: () => openAgentSession(s),
        });
      }
    }
    if (openTerminal) {
      for (const t of terminals) {
        const folder = t.cwd ? projectName(t.cwd) : "";
        out.push({
          key: `term:${t.id}`,
          kind: "terminal",
          title: t.name || "Terminal",
          subtitle: ["Terminal", folder].filter(Boolean).join(" · "),
          status: t.status === "running" ? "running" : "idle",
          updatedAt: Date.parse(t.createdAt) || 0,
          open: () => openTerminal(t.id),
        });
      }
    }
    if (openMacTab) {
      for (const tab of desktop.tabs) {
        if (reachOwnWindow(tab.name)) continue;
        out.push({
          key: "desktop:" + tab.id,
          kind: "terminal",
          title: tab.name || "Terminal",
          subtitle: "On your " + computer,
          status: "running",
          updatedAt: desktop.peeks[tab.id]?.at || 0,
          open: () => openMacTab(tab.id),
        });
      }
    }
    return out.sort((a, b) => {
      const rank = (s: RecentEntry["status"]) =>
        s === "waiting" ? 2 : s === "running" ? 1 : 0;
      return rank(b.status) - rank(a.status) || b.updatedAt - a.updatedAt;
    });
  }, [agentSessions, terminals, openAgentSession, openTerminal, desktop, computer, openMacTab]);

  const filtered = useMemo(() => {
    if (!entries.some(e => e.kind === "chat") || !entries.some(e => e.kind === "terminal")) return entries;
    if (filter === "chats") return entries.filter((e) => e.kind === "chat");
    if (filter === "terminals") return entries.filter((e) => e.kind === "terminal");
    return entries;
  }, [entries, filter]);

  const hasChats = entries.some((e) => e.kind === "chat");
  const hasTerms = entries.some((e) => e.kind === "terminal");
  const shown = filtered.slice(0, 6);

  return (
    <section className="home-recent" aria-label="Recent work">
      <div className="home-recent-head">
        <h2>Recent work</h2>
        {(hasChats && hasTerms) && (
          <div className="home-recent-switch" role="group" aria-label="Filter recent work">
            {(
              [
                ["all", "All"],
                ["chats", "Chats"],
                ["terminals", "Terminals"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={filter === id}
                onClick={() => setFilter(id)}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="home-recent-panel">
        {shown.length ? (
          shown.map((item) => (
            <button
              key={item.key}
              type="button"
              className="home-recent-row"
              onClick={item.open}
            >
              <span className={`home-recent-avatar ${item.agent || "shell"}`}>
                {item.kind === "chat" && item.agent ? (
                  <AgentLogo agent={item.agent} logos={logos} size={22} />
                ) : (
                  <SquareTerminal size={19} aria-hidden="true" />
                )}
              </span>
              <span className="home-recent-copy">
                <strong>{item.title}</strong>
                <small>{item.subtitle}</small>
              </span>
              {item.status === "waiting" ? (
                <span className="home-recent-tag waiting">Needs you</span>
              ) : item.status === "running" ? (
                <span className="home-recent-tag running">
                  <i aria-hidden="true" />
                  {item.kind === "chat" ? "Working" : "Running"}
                </span>
              ) : null}
              {item.updatedAt > 0 && (
                <time className="home-recent-time">{ago(item.updatedAt)}</time>
              )}
              <ChevronRight className="home-recent-next" size={16} aria-hidden="true" />
            </button>
          ))
        ) : (
          <p className="home-recent-empty">
            {filter === "chats"
              ? "No recent chats yet."
              : filter === "terminals"
                ? "No recent terminals yet."
                : "No recent work here yet."}
          </p>
        )}
        {filtered.length > 6 && (
          <button
            type="button"
            className="home-recent-more"
            onClick={openWorkspaceSearch}
          >
            View all work
            <ArrowRight size={15} aria-hidden="true" />
          </button>
        )}
      </div>
    </section>
  );
}
