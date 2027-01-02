import { useSyncExternalStore } from "react";
import { readStoredValue, watchStoredValue, writeStoredValue } from "../utils/appStorage";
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

function applyTheme(theme: WorkbenchTheme) {
  if (current === theme) return;
  current = theme;
  applyWorkbenchTheme();
  listeners.forEach((listener) => listener());
}

export function selectTheme(theme: WorkbenchTheme) {
  applyTheme(theme);
  return writeStoredValue(storageKey, theme.id);
}

export function watchTheme() {
  return watchStoredValue(storageKey, value => applyTheme(resolveTheme(value)));
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useWorkbenchTheme() {
  return useSyncExternalStore(subscribe, getWorkbenchTheme, getWorkbenchTheme);
}
