import { Fragment, useMemo, type RefObject } from "react";
import { FolderOpen, KeyRound, LoaderCircle, Search, X } from "lucide-react";
import { viewScope, useViewState, useViewScroll, useSearchFocus } from "./view-memory";
import type { Peer } from "./api";
import { AgentLogo, type AgentLogos } from "./agent-logos";
import { agentLabel, projectName, projectOfChat, type AgentHealth, type AgentSession, type Team } from "./agent-sessions";
import { mergeHealth } from "./usage";
import { BrandCourier } from "./ReachIdentity";
import { ChatLibraryHeader, FlowRuns, ago, chatRank, firstFew, flowFinder, foldedAway, inFlowTitle, inFlows, needsYou, plainLine, type ChatAppChoice, type WorkflowsEntry } from "./ChatList";
import type { FleetConnections } from "./useFleetConnections";
import {
  chatComputers,
  computerNames,
  listRevision,
  presence,
  sayAbsent,
  useAskEveryComputer,
  useEveryComputer,
  type Absence,
} from "./fleet-chats";
import "./chat-hub.css";

// The All page (docs/ACROSS_AGENTS.md): every agent's chats at once, which
// neither app can show, on every computer this phone is paired with. One
// search across them all, relays under way, and projects: chats grouped by
// folder whatever their agent, with the files each changed lately and a
// warning when two changed the same file. Each computer reads its own
// (server/agent-sessions: search.mjs, overlaps.mjs) and answers on its own
// (fleet-chats.ts); a row from another computer opens there.

type Ref = { agent: string; id: string; title?: string };
// A computer's chats (not archived), as it listed them.
type ComputerChats = { computer: Peer; sessions: AgentSession[] };
type Activity = {
  chats: { agent: string; id: string; title: string; cwd: string; files: { file: string; at: number }[] }[];
  overlaps: { file: string; chats: { agent: string; id: string; title: string; at: number }[] }[];
};
type Hit = { agent: string; id: string; role: string; at: number; snippet: string; title: string; cwd: string; listed: boolean };

// A chat's project: a Claude app worktree belongs to its project's folder.
export { projectOf } from "./agent-sessions";
const base = (file: string) => file.split(/[\\/]/).pop() || file;
const priority = (s: AgentSession) => (needsYou(s) ? 2 : s.status === "running" ? 1 : 0);
// Which heading a chat sits under in Recent. The list is already newest
// first, so each day comes out as one run and the headings stay in order.
// A list this long needs somewhere for the eye to rest, and the day a chat
// last moved is what people remember about it.
export function chatDay(at: number, now = Date.now()) {
  const midnight = (ms: number) => new Date(ms).setHours(0, 0, 0, 0);
  const days = Math.round((midnight(now) - midnight(at)) / 86400000);
  if (!Number.isFinite(days) || days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return "Previous 7 days";
  if (days < 30) return "Previous 30 days";
  return "Older";
}
// The rows of one heading, in the order they already came in.
export function chatDays<T extends { session: AgentSession }>(rows: T[], now = Date.now()) {
  const runs: { day: string; rows: T[] }[] = [];
  for (const row of rows) {
    const day = chatDay(row.session.updatedAt, now);
    const last = runs[runs.length - 1];
    if (last && last.day === day) last.rows.push(row);
    else runs.push({ day, rows: [row] });
  }
  return runs;
}
const COUNTS = ["", "one", "two", "three", "four"];
const whoChanged = (chats: { agent: string; title: string }[]) => {
  const named = new Map<string, { agent: string; title: string; n: number }>();
  for (const c of chats) {
    const title = plainLine(c.title) || "a chat";
    const one = named.get(`${c.agent}\n${title}`) || { agent: c.agent, title, n: 0 };
    one.n++;
    named.set(`${c.agent}\n${title}`, one);
  }
  const said = [...named.values()].map(({ agent, title, n }) =>
    n > 1 ? `${COUNTS[n] || n} ${agentLabel(agent)} chats named “${title}”` : `${agentLabel(agent)} (“${title}”)`,
  );
  return said.length > 1 ? `${said.slice(0, -1).join(", ")} and ${said.at(-1)}` : said[0] || "";
};
// Which computer a row is on, when the page covers more than one.
const Where = ({ computer }: { computer: Peer }) => <span className="hub-computer">{computer.name}</span>;

// One search across every agent's conversations on every computer: the
// chats' names at once, what was said in them from each computer as it
// answers, newest first.
function SearchAll({
  scope,
  computers,
  lists,
  labelled,
  logos,
  field,
  onOpen,
}: {
  scope: string;
  computers: Peer[];
  lists: ComputerChats[];
  labelled: boolean;
  logos: AgentLogos;
  field: RefObject<HTMLInputElement | null>;
  onOpen: (computer: Peer, chat: Ref) => void;
}) {
  const [query, setQuery] = useViewState(scope, "query", "");
  const q = query.trim();
  const found = useAskEveryComputer<{ results: Hit[]; partial: boolean }>(
    computers,
    q.length >= 2 ? `/api/sessions/search?q=${encodeURIComponent(q)}` : null,
    300,
  );
  const busy = !!found?.waiting.length;
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const named = q
    ? lists
        .flatMap(({ computer, sessions }) =>
          sessions
            .filter((s) => !s.archived && words.every((w) => [s.title, projectName(s.cwd), agentLabel(s.agent)].join(" ").toLowerCase().includes(w)))
            .map((s) => ({ computer, s })),
        )
        .sort((a, b) => b.s.updatedAt - a.s.updatedAt)
        .slice(0, 5)
    : [];
  const answered = computers.flatMap((computer) => {
    const value = found?.answers[computer.id]?.value;
    return value ? [{ computer, value }] : [];
  });
  const said = answered
    .flatMap(({ computer, value }) => (Array.isArray(value.results) ? value.results : []).filter((h) => h.listed).map((h) => ({ computer, h })))
    .sort((a, b) => (b.h.at || 0) - (a.h.at || 0));
  const partial = answered.filter(({ value }) => value.partial).map(({ computer }) => computer.name);
  const failed = computers.flatMap((computer) => {
    const answer = found?.answers[computer.id];
    return answer?.absence ? [{ name: computer.name, absence: answer.absence, message: answer.message || "" }] : [];
  });
  return (
    <section className="hub-search" aria-label="Search all chats">
      <label className="chat-list-search">
        <Search size={16} aria-hidden="true" />
        <input
          ref={field}
          type="search"
          placeholder="Search all chats"
          aria-label="Search all chats"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {busy ? (
          <LoaderCircle size={15} className="spin" />
        ) : (
          query && (
            <button aria-label="Clear search" onClick={() => setQuery("")}>
              <X size={15} />
            </button>
          )
        )}
      </label>
      {q.length >= 2 && (
        <div className="hub-results">
          {named.map(({ computer, s }) => (
            <button
              key={`n:${computer.id}:${s.agent}:${s.id}`}
              className="hub-hit"
              onClick={() => onOpen(computer, { agent: s.agent, id: s.id, title: s.title })}
            >
              <AgentLogo agent={s.agent} logos={logos} size={16} />
              <span className="hub-hit-copy">
                <strong>{plainLine(s.title || "") || "New chat"}</strong>
                <small>
                  {labelled && <Where computer={computer} />}
                  {agentLabel(s.agent)} · {projectName(s.cwd)}
                </small>
              </span>
              <time>{ago(s.updatedAt)}</time>
            </button>
          ))}
          {said.map(({ computer, h }, i) => (
            <button
              key={`s:${computer.id}:${h.agent}:${h.id}:${i}`}
              className="hub-hit"
              onClick={() => onOpen(computer, { agent: h.agent, id: h.id, title: h.title })}
            >
              <AgentLogo agent={h.agent} logos={logos} size={16} />
              <span className="hub-hit-copy">
                <strong>{plainLine(h.title) || "A chat"}</strong>
                <small>
                  {labelled && <Where computer={computer} />}
                  {h.role === "user" ? "You: " : `${agentLabel(h.agent)}: `}
                  {h.snippet}
                </small>
              </span>
              {!!h.at && <time>{ago(h.at)}</time>}
            </button>
          ))}
          {!busy && answered.length > 0 && !named.length && !said.length && <p className="hub-note">Nothing found in any chat.</p>}
          {partial.length > 0 && (
            <p className="hub-note">
              Still reading older chats{labelled ? ` on ${computerNames(partial)}` : ""}; search again in a moment for those.
            </p>
          )}
          {failed.length > 0 && (
            <p className="hub-note bad">{computers.length > 1 ? sayAbsent(failed) : failed[0].message}</p>
          )}
        </div>
      )}
    </section>
  );
}

export default function ChatHub({
  active = true,
  peer,
  computers,
  connections,
  sessions,
  teams = [],
  logos,
  apps,
  appPending,
  pending,
  onAgentChange,
  onOpen,
  onOpenOn,
  onNew,
  onRefresh,
  onReview,
  workflows,
  health = [],
  onProviders,
  providerCount = 0,
  currentApp = "all",
}: {
  peer: Peer;
  active?: boolean;
  // Every computer this phone is paired with, and their live connections
  // (useFleetConnections): the page covers them all.
  computers?: Peer[];
  connections?: FleetConnections;
  sessions: AgentSession[] | null;
  teams?: Team[];
  logos: AgentLogos;
  apps: ChatAppChoice[];
  appPending: Record<string, number>;
  pending: number;
  onAgentChange: (agent: string) => void;
  onOpen: (chat: Ref) => void;
  // A chat on another computer: switches to that computer and opens it there.
  onOpenOn?: (computer: Peer, chat: Ref) => void;
  onNew?: (cwd?: string) => void;
  onRefresh?: () => void;
  onReview?: () => void;
  // The Workflows icon at the top (Workflows.tsx).
  workflows?: WorkflowsEntry;
  // This computer's agents (the live feed); the others' are asked here.
  health?: AgentHealth[];
  // Manage API key & local providers (Venice, Ollama, vLLM, OpenAI, Anthropic, custom).
  onProviders?: () => void;
  providerCount?: number;
  currentApp?: string;
}) {
  const scope = viewScope(peer, `chats:${currentApp}`);
  const [searchOpen, setSearchOpen] = useViewState(scope, "search", false);
  const { field, requestFocus } = useSearchFocus<HTMLInputElement>(searchOpen);
  const scroll = useViewScroll<HTMLDivElement>(scope, active, sessions !== null);
  // This computer first, then the others (when a chat there can be opened).
  const fleet = useMemo(() => (onOpenOn ? chatComputers(peer, computers) : [peer]), [peer, computers, !!onOpenOn]);
  const others = fleet.slice(1);
  // The others' chat lists (this one's is the live feed), read again when a
  // computer says its list changed.
  const lists = useEveryComputer<{ sessions?: AgentSession[] }>(others, () => "/api/sessions", 20000, {
    connections,
    versioned: true,
    nudge: (p) => `${presence(connections?.[p.id])} ${listRevision(connections?.[p.id])}`,
  });
  const activities = useEveryComputer<Activity>(fleet, () => "/api/sessions/activity", 20000, {
    connections,
    nudge: (p) => presence(connections?.[p.id]),
  });
  const activityOf = (computer: Peer) => activities[computer.id]?.value;
  // Usage is the account's, not the computer's: each agent as the fullest
  // reading any computer has (usage.ts).
  const healths = useEveryComputer<{ agents?: AgentHealth[] }>(others, () => "/api/sessions/health", 60000, {
    connections,
    nudge: (p) => presence(connections?.[p.id]),
  });
  const usage = useMemo(
    () => mergeHealth([health, ...others.map((c) => (Array.isArray(healths[c.id]?.value?.agents) ? healths[c.id].value!.agents! : []))]),
    [health, healths, others],
  );
  // The computers whose chats aren't here, and why (one still being asked
  // isn't said: its chats usually follow in a moment).
  const absent = others.flatMap((computer) => {
    const absence = lists[computer.id]?.absence;
    return absence && absence !== "asking" ? [{ computer, absence }] : [];
  });
  const missing = (computer: Peer, ...why: Absence[]) => absent.some((a) => a.computer.id === computer.id && why.includes(a.absence));
  // The ones that can show chats here (not one that keeps them from this
  // phone), and the ones to ask (not one that wants this phone paired again).
  const covered = fleet.filter((computer) => !missing(computer, "owner"));
  const asked = covered.filter((computer) => !missing(computer, "access"));
  const labelled = covered.length > 1;
  const names = computerNames(covered.map((computer) => computer.name));
  const openOn = (computer: Peer, chat: Ref) => (computer.id === peer.id ? onOpen(chat) : onOpenOn?.(computer, chat));
  const [opened, setOpened] = useViewState<string[]>(scope, "folders", []);
  // Projects first: a workflow's chats sit together under its line in All
  // (test/workflow-chat-groups-ui.test.mjs), and folders beyond the first
  // few stay reachable. Recent, below, is one tap away.
  const [working, setWorking] = useViewState(scope, "working", false);
  const [grouped, setGrouped] = useViewState(scope, "groupByProject", false);
  const [recentLimit, setRecentLimit] = useViewState(scope, "recentLimit", 20);

  const all = useMemo(() => (sessions || []).filter((s) => !s.archived), [sessions]);
  const chatLists = useMemo<ComputerChats[]>(
    () => [
      { computer: peer, sessions: all },
      ...others.flatMap((computer) => {
        const list = lists[computer.id]?.value?.sessions;
        return Array.isArray(list) ? [{ computer, sessions: list.filter((s) => !s.archived && (currentApp === "all" || s.agent === currentApp)) }] : [];
      }),
    ],
    [peer, all, lists, currentApp],
  );
  const recent = useMemo(() => chatLists
    .flatMap(({ computer, sessions }) => sessions.map((session) => ({ computer, session })))
    .sort((a, b) => b.session.updatedAt - a.session.updatedAt), [chatLists]);
  const running = recent.filter(({ session }) => session.status === "running" && !needsYou(session));
  const projects = useMemo(() => {
    const map = new Map<string, { computer: Peer; root: string; list: AgentSession[] }>();
    for (const { computer, sessions } of chatLists) {
      for (const s of sessions) {
        const root = projectOfChat(s);
        const key = `${computer.id}\n${root}`;
        const group = map.get(key) || { computer, root, list: [] };
        group.list.push(s);
        map.set(key, group);
      }
    }
    return [...map.entries()]
      .map(([key, group]) => ({
        ...group,
        key,
        list: group.list.sort((a, b) => priority(b) - priority(a) || (b.updatedAt || 0) - (a.updatedAt || 0)),
      }))
      .sort((a, b) => Math.max(...b.list.map((s) => s.updatedAt || 0)) - Math.max(...a.list.map((s) => s.updatedAt || 0)));
  }, [chatLists]);
  // This computer's workflows: each one's chats together (FlowRuns).
  const flowsOf = useMemo(() => flowFinder(workflows?.list), [workflows?.list]);
  const changedBy = new Map(
    fleet.flatMap((computer) => {
      const chats = activityOf(computer)?.chats;
      return (Array.isArray(chats) ? chats : []).map((c) => [`${computer.id}\n${c.agent}:${c.id}`, c] as const);
    }),
  );
  const crews = teams.filter((t) => t.state === "active");
  const renderRow = (computer: Peer, s: AgentSession, flow?: ReturnType<typeof flowsOf>) => {
    const files = changedBy.get(`${computer.id}\n${s.agent}:${s.id}`)?.files || [];
    const providerTag = s.providerName || agentLabel(s.agent);
    return (
      <button
        key={`${computer.id}:${s.agent}:${s.id}`}
        className={`chat-card ac-chat-card ${needsYou(s) ? "waiting" : s.status}`}
        aria-label={`${s.title || "New chat"}, ${providerTag}${labelled ? `, on ${computer.name}` : ""}`}
        onClick={() => openOn(computer, s)}
      >
        <span className={`chat-entry-logo ${s.agent}`} title={providerTag}>
          <AgentLogo agent={s.agent} logos={logos} size={20} />
        </span>
        <span className="chat-entry-copy">
          <strong>{(flow ? inFlowTitle(plainLine(s.title || "")) : plainLine(s.title || "")) || "New chat"}</strong>
          {(s.agent === "api" || !grouped) && (
            <span className="hub-provider-name">
              {providerTag}
              {s.agent === "api" && s.model && ` · ${s.model}`}
              {!grouped && projectName(s.cwd) && ` · ${projectName(s.cwd)}`}
              {!grouped && labelled && ` · ${computer.name}`}
            </span>
          )}
          <span className={`chat-card-preview ${files.length ? "hub-changed" : ""}`}>
            {files.length
              ? `Changed ${files
                  .slice(0, 3)
                  .map((f) => base(f.file))
                  .join(", ")}${files.length > 3 ? ` +${files.length - 3}` : ""}`
              : s.prompts?.[0]?.title || plainLine(s.preview || "") || providerTag}
          </span>
        </span>
        <span className="chat-entry-tail">
          {needsYou(s) ? (
            <span className="chat-row-status waiting" aria-label="Needs you" title="Needs you">
              <span className="chat-state-dot" />
              Needs you
            </span>
          ) : s.status === "running" ? (
            <span className="chat-row-status running" aria-label="Working" title="Working">
              <LoaderCircle className="spin" size={13} aria-hidden="true" />
              Working
            </span>
          ) : null}
          <time className="chat-card-time" dateTime={new Date(s.updatedAt).toISOString()}>
            {ago(s.updatedAt)}
          </time>
        </span>
      </button>
    );
  };
  return (
    <div ref={scroll} className="chat-library chat-hub">
      <ChatLibraryHeader
        peer={peer}
        apps={apps}
        value={currentApp}
        logos={logos}
        pending={appPending}
        onChange={onAgentChange}
        onNew={onNew ? () => onNew() : undefined}
        onRefresh={onRefresh}
        workflows={workflows}
        health={usage}
        searchOpen={searchOpen}
        onSearch={() => { if (!searchOpen) requestFocus(); setSearchOpen(!searchOpen); }}
      />
      {absent.length > 0 && (
        <p className="hub-fleet-note" role="status">
          {sayAbsent(absent.map(({ computer, absence }) => ({ name: computer.name, absence })))}
        </p>
      )}
      <div hidden={!searchOpen}>
        <SearchAll scope={scope} computers={asked} lists={chatLists} labelled={labelled} logos={logos} field={field} onOpen={openOn} />
      </div>
      <details className="conversation-options">
        <summary>{working ? "Working" : grouped ? "Projects" : "Conversations"}</summary>
        <div className="hub-list-bar">
        <div className="hub-view-switch" role="group" aria-label="Organize chats">
          <button type="button" aria-pressed={!working && !grouped} onClick={() => { setWorking(false); setGrouped(false); }}>Recent</button>
          <button type="button" aria-pressed={!working && grouped} onClick={() => { setWorking(false); setGrouped(true); }}>Projects</button>
          <button type="button" aria-pressed={working} onClick={() => setWorking(true)}>Working</button>
          {!!pending && onReview && (
            <button type="button" className="chat-review-link" onClick={onReview}>
              Needs you <strong>{pending}</strong>
            </button>
          )}
        </div>
        {onProviders && (
          <button type="button" className="hub-provider-button" onClick={onProviders}>
            <KeyRound size={15} aria-hidden="true" />
            {providerCount ? "Providers" : "Connect a provider"}
          </button>
        )}
      </div>
      </details>
      {!working && crews.length > 0 && (
        <section className="hub-card hub-teams" aria-label="Teams">
          <header>
            <h2>Teams</h2>
          </header>
          {crews.map((t) => {
            const working = t.tasks.filter((x) => x.state === "working");
            return (
              <button key={t.id} className="hub-team" onClick={() => onOpen(t.lead)}>
                <span className="hub-team-crew" aria-hidden="true">
                  <AgentLogo agent={t.lead.agent} logos={logos} size={18} />
                  <i />
                  {t.helpers.map((h, n) => (
                    <AgentLogo key={`${h}${n}`} agent={h} logos={logos} size={16} />
                  ))}
                </span>
                <span className="hub-team-copy">
                  <strong>{plainLine(t.title) || "A team"}</strong>
                  <small>
                    {agentLabel(t.lead.agent)} leads ·{" "}
                    {working.length ? `${working.length} helper${working.length === 1 ? "" : "s"} working` : `${t.tasks.length} task${t.tasks.length === 1 ? "" : "s"} so far`}
                  </small>
                </span>
              </button>
            );
          })}
        </section>
      )}
      {!sessions ? (
        <p className="chat-list-note" role="status">
          <LoaderCircle size={15} className="spin" /> Finding your conversations…
        </p>
      ) : working ? (
        <section className="hub-recent" aria-label="Working chats">
          {running.map(({ computer, session }) => renderRow(computer, session))}
          {!running.length && <p className="chat-list-note" role="status">No chats are running.</p>}
        </section>
      ) : grouped ? (
        <section className="chat-projects" aria-label="Conversations">
          {projects.map(({ key, computer, root, list }) => {
            const open = opened.includes(key);
            const overlaps = activityOf(computer)?.overlaps;
            const warn = (Array.isArray(overlaps) ? overlaps : []).filter(
              (o) => root && o.file.replace(/\\/g, "/").startsWith(root.replace(/\\/g, "/").replace(/\/$/, "") + "/"),
            );
            const flowOf = (s: AgentSession) => (computer.id === peer.id ? flowsOf(s) : undefined);
            const rows = inFlows(list, flowOf);
            const few = firstFew(rows, flowOf, chatRank);
            return (
              <section
                className="chat-group chat-project-group hub-project"
                key={key}
                aria-label={`${projectName(root) || "Workspace"} conversations${labelled ? ` on ${computer.name}` : ""}`}
              >
                <div className="chat-group-heading">
                  <h2 title={root || undefined}>
                    <FolderOpen size={14} />
                    <span className="chat-project-name">{projectName(root) || "Workspace"}</span>
                    {labelled && <Where computer={computer} />}
                  </h2>
                </div>
                {warn.length > 0 && (
                  <details className="hub-file-activity">
                    <summary>{warn.length} shared {warn.length === 1 ? "file" : "files"} edited recently</summary>
                    <p className="hub-note">Multiple chats edited these files. This does not necessarily mean their changes conflict.</p>
                    {warn.map((o) => (
                      <p key={o.file} className="hub-overlap" role="note">
                        <span>
                          <strong>{o.file.slice(root.replace(/[\\/]$/, "").length + 1) || base(o.file)}</strong> changed by{" "}
                          {whoChanged(o.chats)} in the last half hour.
                        </span>
                      </p>
                    ))}
                  </details>
                )}
                <div className="chat-entries">
                  <FlowRuns
                    list={open ? rows : rows.slice(0, few)}
                    flowOf={flowOf}
                    rank={chatRank}
                    onOpenFlow={workflows?.onOpenFlow}
                    row={(s) => renderRow(computer, s, flowOf(s))}
                  />
                </div>
                {list.length > few && (
                  <button
                    className="chat-list-more"
                    aria-expanded={open}
                    onClick={() => setOpened((o) => (open ? o.filter((r) => r !== key) : [...o, key]))}
                  >
                    {open ? "Show fewer" : `Show all ${list.length - foldedAway(rows, flowOf, chatRank)}`}
                  </button>
                )}
              </section>
            );
          })}
          {!projects.length && <p className="chat-list-note">No conversations yet on {names}.</p>}
        </section>
      ) : (
        <section className="hub-recent" aria-label="Recent chats">
          {chatDays(recent.slice(0, recentLimit)).map(({ day, rows }) => (
            <Fragment key={day}>
              <h2 className="hub-day">{day}</h2>
              {rows.map(({ computer, session }) => renderRow(computer, session))}
            </Fragment>
          ))}
          {recent.length > recentLimit && (
            <button type="button" className="chat-list-more" onClick={() => setRecentLimit(recentLimit + 20)}>Show more chats</button>
          )}
          {!recent.length && <p className="chat-list-note">No conversations yet on {names}.</p>}
        </section>
      )}
      {/* The list fades out under the floating pill and bar rather than
          colliding with them (Apple's scroll edge effect). An element, not
          a ::after on the page: the pager mounts the next app's list
          alongside this one mid-swipe, and two scrims would stack. */}
      {active && <div className="hub-edge" aria-hidden="true" />}
      {onNew && <button className="chat-quick-new" aria-label="New chat" onClick={() => onNew()}>
        <span className="chat-compose-mascot" aria-hidden="true"><BrandCourier active /></span>
        <span className="chat-quick-label">New chat</span>
      </button>}
    </div>
  );
}
