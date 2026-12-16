import { createPortal } from "react-dom";
import { useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  FileText,
  Folder,
  House,
  LayoutGrid,
  MessageCircle,
  MonitorUp,
  Search,
  Settings,
  SquareTerminal,
  UserPlus,
  UsersRound,
  MonitorSmartphone,
  Command,
} from "lucide-react";
import { pageAccessible, type WorkspaceCapabilities } from "./capabilities";
import ScreenPopup from "./ScreenPopup";
import "./workspace-search.css";

export type WorkItem = {
  kind: "terminal" | "files" | "sessions";
  id: string;
  title: string;
  detail: string;
  open: () => void;
};
const icons = {
  terminal: SquareTerminal,
  files: FileText,
  sessions: MessageCircle,
};
export function ContinueWork({ items }: { items: WorkItem[] }) {
  const seen = new Set<WorkItem["kind"]>();
  const rows = items.filter((item) => {
    if (seen.has(item.kind)) return false;
    seen.add(item.kind);
    return true;
  });
  if (!rows.length) return null;
  return (
    <section className="resume-work" aria-label="Continue working">
      <h2>Continue working</h2>
      <div>
        {rows.map(({ kind, title, detail, open }) => {
          const Icon = icons[kind];
          return (
            <button key={kind} onClick={open} data-tool={kind}>
              <Icon size={19} />
              <span>
                <strong>{title}</strong>
                <small>{detail}</small>
              </span>
              <ArrowUpRight size={16} />
            </button>
          );
        })}
      </div>
    </section>
  );
}

const routes = [
  ["overview", "Home", House, "dashboard"],
  ["terminal", "Open terminal", SquareTerminal, "shell command console"],
  ["files", "Find a file", Folder, "folders browse files"],
  ["sessions", "Open chat", MessageCircle, "resume agent session"],
  ["screen", "Open screen", MonitorUp, "take control desktop"],
  ["invite:new", "Invite someone", UserPlus, "share agent person"],
  ["invite", "Agents & people", UsersRound, "manage access permissions"],
  ["tools", "Tools", LayoutGrid, "pin shortcuts"],
  ["settings", "Settings", Settings, "preferences privacy appearance"],
] as const;

export default function WorkspaceSearch({
  features,
  navigate,
  switchComputer,
  shortcuts,
  items,
  page,
}: {
  features: WorkspaceCapabilities;
  navigate: (page: string) => void;
  switchComputer: () => void;
  shortcuts?: () => void;
  items: WorkItem[];
  page: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const show = () => {
    setQuery("");
    setIndex(0);
    setOpen(true);
  };
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (
        !(event.metaKey || event.ctrlKey) ||
        event.key.toLowerCase() !== "k" ||
        event.altKey ||
        event.shiftKey ||
        event.defaultPrevented ||
        event.isComposing ||
        document.querySelector("dialog[open]") ||
        (event.target instanceof Element &&
          event.target.closest(
            "input,textarea,[contenteditable=true],.xterm,.simple-screen",
          ))
      )
        return;
      event.preventDefault();
      show();
    };
    window.addEventListener("keydown", key);
    window.addEventListener("reach:search", show);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("reach:search", show);
    };
  }, []);
  useEffect(() => {
    if (open) input.current?.focus();
  }, [open]);
  useEffect(() => {
    setOpen(false);
  }, [page]);
  const actions = [
    ...routes
      .filter(
        ([id]) => pageAccessible(id.split(":")[0], features) && id !== page,
      )
      .map(([id, title, Icon, words]) => ({
        id,
        title,
        Icon,
        words,
        detail: "",
        run: () => navigate(id),
      })),
    {
      id: "switch",
      title: "Switch computer",
      Icon: MonitorSmartphone,
      words: "devices",
      detail: "",
      run: switchComputer,
    },
    ...(shortcuts && features.shortcuts
      ? [
          {
            id: "shortcuts",
            title: "Computer shortcuts",
            Icon: Command,
            words: "launch",
            detail: "",
            run: shortcuts,
          },
        ]
      : []),
    ...items
      .filter((item) => pageAccessible(item.kind, features))
      .map(({ kind, id, title, detail, open }) => ({
        id: kind + id,
        title,
        detail,
        Icon: icons[kind],
        words: "resume " + kind,
        run: open,
      })),
  ].filter((a) =>
    query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .every((word) =>
        (a.title + " " + a.words + " " + a.detail).toLowerCase().includes(word),
      ),
  );
  const selected = Math.min(index, actions.length - 1);
  const pick = (i: number) => {
    if (actions[i]) {
      setOpen(false);
      actions[i].run();
    }
  };
  return (
    <>
      <button
        className="icon-button workspace-search"
        aria-label="Search Reach"
        aria-haspopup="dialog"
        title="Search Reach (⌘K / Ctrl K)"
        onClick={show}
      >
        <Search size={19} />
      </button>
      {open &&
        createPortal(
          <ScreenPopup
            title="Search Reach"
            className="reach-search"
            onClose={() => setOpen(false)}
          >
            <input
              ref={input}
              aria-label="Search Reach"
              placeholder="Search tools and recent work"
              autoComplete="off"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setIndex(0);
                if (results.current) results.current.scrollTop = 0;
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  pick(selected);
                }
                if (
                  actions.length &&
                  (e.key === "ArrowDown" || e.key === "ArrowUp")
                ) {
                  e.preventDefault();
                  const next =
                    (selected +
                      (e.key === "ArrowDown" ? 1 : -1) +
                      actions.length) %
                    actions.length;
                  setIndex(next);
                  results.current?.children[next]?.scrollIntoView?.({
                    block: "nearest",
                  });
                }
              }}
            />
            <div className="reach-results" ref={results}>
              {actions.map(({ id, title, detail, Icon }, i) => (
                <button
                  key={id}
                  aria-current={i === selected}
                  onClick={() => pick(i)}
                >
                  <Icon size={18} />
                  <span>
                    {title}
                    {detail && <small>{detail}</small>}
                  </span>
                  <ArrowUpRight size={16} />
                </button>
              ))}
              {!actions.length && (
                <p role="status">No matching tools or recent work.</p>
              )}
            </div>
          </ScreenPopup>,
          document.body,
        )}
    </>
  );
}

export const openWorkspaceSearch = () =>
  window.dispatchEvent(new Event("reach:search"));
