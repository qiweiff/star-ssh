import { useSyncExternalStore } from "react";
import { readStoredValue, writeStoredValue } from "../utils/appStorage";
import { resolveTheme, type WorkbenchTheme } from "./palettes";

const storageKey = "color-theme";
const listeners = new Set<() => void>();
let current = resolveTheme(readStoredValue(storageKey, null));

export function getWorkbenchTheme() {
  return current;
}

// Apply to html so menus, tooltips and tab-scoped dialogs share the same palette.
export function applyWorkbenchTheme() {
  const root = document.documentElement;
  root.dataset.theme = current.id;
  for (const [property, value] of Object.entries(current.css)) {
    if (property.startsWith("--")) root.style.setProperty(property, value);
  }
  root.style.colorScheme = current.scheme;
}

export function selectTheme(theme: WorkbenchTheme) {
  current = theme;
  applyWorkbenchTheme();
  const saved = writeStoredValue(storageKey, theme.id);
  listeners.forEach((listener) => listener());
  return saved;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useWorkbenchTheme() {
  return useSyncExternalStore(subscribe, getWorkbenchTheme, getWorkbenchTheme);
}
