import { useEffect, useRef, useState, type RefObject } from "react";
import { Check, Copy } from "lucide-react";
import type { Terminal } from "@xterm/xterm";
import ScreenPopup from "./ScreenPopup";

// A phone cannot select text drawn by xterm. Offer a frozen, selectable
// viewport instead. Never dump scrollback or send Ctrl+C to a running job.
export function visibleOutput(term: Terminal) {
  const buffer = term.buffer.active;
  let text = "";
  for (let row = 0; row < term.rows; row++) {
    const line = buffer.getLine(buffer.viewportY + row);
    if (!line) break;
    if (row && !line.isWrapped) text += "\n";
    text += line.translateToString(true);
  }
  return text.trimEnd();
}

export default function TerminalCopy({
  terminal,
  className,
}: {
  terminal: RefObject<Terminal | null>;
  className?: string;
}) {
  const [preview, setPreview] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [miss, setMiss] = useState(false);
  const [copied, setCopied] = useState(false);
  const [manual, setManual] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const pending = useRef(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  const write = async (text: string) => {
    if (pending.current) return;
    pending.current = true;
    try {
      await navigator.clipboard.writeText(text);
      setPreview(null);
      setCopied(true);
    } catch {
      setPreview(text);
      setManual(true);
    } finally {
      pending.current = false;
    }
  };
  const copy = () => {
    const term = terminal.current;
    if (!term || pending.current) return;
    setManual(false);
    setQuery("");
    setMiss(false);
    setCopied(false);
    const selection = term.getSelection();
    if (selection) void write(selection);
    else setPreview(visibleOutput(term));
  };
  return (
    <>
      <button
        type="button"
        className={className}
        aria-label="Copy terminal text"
        title="Copy selection or choose visible output"
        onPointerDown={(e) => e.preventDefault()}
        onMouseDown={(e) => e.preventDefault()}
        onClick={copy}
      >
        {copied ? (
          <Check className="terminal-copy-ok" size={18} />
        ) : (
          <Copy size={17} />
        )}
      </button>
      {preview !== null && (
        <ScreenPopup
          title="Copy terminal text"
          className="terminal-copy"
          onClose={() => setPreview(null)}
        >
          <p className="screen-popup-hint" role="status">
            {!preview
              ? "There’s no visible text to copy."
              : manual
                ? "Hold the text and choose Copy on this device."
                : "Select part of the visible output, or copy it all."}
          </p>
          {preview && (
            <>
              <form
                className="output-find"
                onSubmit={(e) => {
                  e.preventDefault();
                  const field = area.current;
                  if (!field || !query) return;
                  const next = preview.indexOf(query, field.selectionEnd);
                  const at = next < 0 ? preview.indexOf(query) : next;
                  setMiss(at < 0);
                  if (at < 0) return;
                  field.focus();
                  field.setSelectionRange(at, at + query.length);
                  const line = preview.slice(0, at).split("\n").length - 1;
                  field.scrollTop =
                    line * parseFloat(getComputedStyle(field).lineHeight) -
                    field.clientHeight / 2;
                }}
              >
                <input
                  type="search"
                  value={query}
                  placeholder="Find in visible output"
                  aria-label="Find in visible output"
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setMiss(false);
                  }}
                />
                <button
                  type="submit"
                  disabled={!query}
                  className="button secondary"
                >
                  Find next
                </button>
              </form>
              {miss && <span role="status">No match in visible output.</span>}
              <textarea
                ref={area}
                readOnly
                aria-label="Visible output"
                value={preview}
                rows={10}
              />
              <button
                className="button primary"
                type="button"
                onClick={() => {
                  const field = area.current!;
                  void write(
                    preview.slice(field.selectionStart, field.selectionEnd) ||
                      preview,
                  );
                }}
              >
                Copy text
              </button>
            </>
          )}
        </ScreenPopup>
      )}
    </>
  );
}
