import { useState } from "react";
import {
  ArrowUpFromLine,
  Maximize,
  Minimize,
  RotateCcw,
  Search,
  TerminalSquare,
  X,
} from "lucide-react";
import ScreenPopup from "./ScreenPopup";

// Only explicit drafts are remembered, in memory for this terminal view.
// Never infer commands from keystrokes, scrollback or password prompts.
export default function TerminalActions({
  title,
  connected,
  insert,
  interrupt,
  recall,
  focus,
  onFocus,
  search,
}: {
  title: string;
  connected: boolean;
  insert: (text: string) => boolean;
  interrupt: () => void;
  recall: () => void;
  focus: boolean;
  onFocus: () => void;
  search?: () => void;
}) {
  const [saved, setSaved] = useState<string[]>([]);
  const [draft, setDraft] = useState<string | null>(null);
  const valid = !!draft?.trim() && !/[\x00-\x1f\x7f-\x9f]/.test(draft);
  return (
    <>
      <div
        className="shell-actions"
        role="group"
        aria-label="Shell actions"
        onMouseDown={(e) => e.preventDefault()}
      >
        <div
          className="shell-scroll"
          role="group"
          aria-label="Commands and pins"
        >
          <button onClick={() => setDraft("")}>
            <TerminalSquare size={15} />
            Commands
          </button>
          <button disabled={!connected} onClick={interrupt} title="Send Ctrl+C">
            Interrupt
          </button>
          <button
            disabled={!connected}
            onClick={recall}
            title="Recall the previous line with Up. Review before Enter."
          >
            <RotateCcw size={14} />
            Recall
          </button>
          {saved.map((command) => (
            <button key={command} onClick={() => setDraft(command)}>
              <code>{command}</code>
            </button>
          ))}
        </div>
        {search && (
          <button onClick={search} aria-label="Search Reach">
            <Search size={16} />
          </button>
        )}
        <button
          aria-label={focus ? "Exit terminal focus" : "Focus terminal"}
          onClick={onFocus}
        >
          {focus ? <Minimize size={16} /> : <Maximize size={16} />}
        </button>
      </div>
      {draft !== null && (
        <ScreenPopup
          title="Commands"
          className="command-editor"
          onClose={() => setDraft(null)}
        >
          <label>
            Draft for {title}
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              maxLength={1024}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder="Type a command"
            />
          </label>
          <p>
            Insert at the current prompt. Review the line in the terminal before
            pressing Enter.
          </p>
          <div>
            <button
              className="button secondary"
              disabled={!valid || saved.includes(draft) || saved.length >= 6}
              onClick={() => {
                setSaved([...saved, draft]);
                setDraft("");
              }}
            >
              Pin
            </button>
            <button
              className="button primary"
              disabled={!valid || !connected}
              onClick={() => {
                if (insert(draft)) setDraft(null);
              }}
            >
              <ArrowUpFromLine size={16} />
              Insert
            </button>
          </div>
          <p>
            Up to six pins stay here until you switch sessions or leave
            Terminal.
          </p>
          {saved.map((command) => (
            <div key={command}>
              <button
                className="command-draft"
                onClick={() => setDraft(command)}
              >
                {command}
              </button>
              <button
                className="icon-button"
                aria-label="Unpin command"
                onClick={() =>
                  setSaved(saved.filter((line) => line !== command))
                }
              >
                <X size={18} />
              </button>
            </div>
          ))}
        </ScreenPopup>
      )}
    </>
  );
}
