import { useState } from "react";
import { SlidersHorizontal } from "lucide-react";
import { screenActionGroups } from "./screen-action-catalog";
import "./control-preferences.css";

const storageKey = "reach.screen.pins";
export function useScreenPins(platform: string) {
  const actions = screenActionGroups(platform).flatMap((group) => group.items);
  const [ids, setIds] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) || "[]");
      return Array.isArray(saved)
        ? [...new Set<string>(saved)]
            .filter((id) => actions.some((a) => a.id === id))
            .slice(0, 3)
        : [];
    } catch {
      return [];
    }
  });
  const pinned = ids.flatMap((id) => actions.filter((a) => a.id === id));
  const toggle = (id: string) => {
    const next = ids.includes(id)
      ? ids.filter((i) => i !== id)
      : [...ids, id].slice(0, 3);
    setIds(next);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      /* This view only. */
    }
  };
  const editor = (
    <details className="pin-editor">
      <summary>
        <SlidersHorizontal size={18} />
        Quick actions<span>{ids.length} / 3</span>
      </summary>
      <p>
        Pin up to three shortcuts above the controller. Tap a pinned shortcut
        here to remove it.
      </p>
      <div>
        {actions.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={ids.includes(item.id)}
            disabled={ids.length === 3 && !ids.includes(item.id)}
            onClick={() => toggle(item.id)}
          >
            {item.short || item.label}
          </button>
        ))}
      </div>
    </details>
  );
  return { pinned, editor };
}

export function ControlPreferences({ platform }: { platform: string }) {
  return useScreenPins(platform).editor;
}
