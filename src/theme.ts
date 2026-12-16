import { useSyncExternalStore } from "react";

export type Theme = "dark" | "light";

const THEME_KEY = "reach.theme";
const THEME_COLORS: Record<Theme, string> = {
  dark: "#101118",
  light: "#fafbfc",
};

const listeners = new Set<() => void>();
let current: Theme = readStoredTheme();

function readStoredTheme(): Theme {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    /* Storage blocked; use default. */
  }
  return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

function applyToDocument(theme: Theme) {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.background = THEME_COLORS[theme];
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = THEME_COLORS[theme];
}

export function initTheme() {
  current = readStoredTheme();
  applyToDocument(current);
}

export function getTheme(): Theme {
  return current;
}

export function setTheme(next: Theme) {
  if (next !== "dark" && next !== "light") return;
  current = next;
  applyToDocument(next);
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    /* Keep theme for this visit. */
  }
  for (const listener of listeners) listener();
}

export function toggleTheme() {
  setTheme(current === "dark" ? "light" : "dark");
}

export function subscribeTheme(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useTheme(): [Theme, (next: Theme) => void, () => void] {
  const theme = useSyncExternalStore<Theme>(subscribeTheme, getTheme, () => "dark");
  return [theme, setTheme, toggleTheme];
}

initTheme();
