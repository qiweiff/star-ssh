import { useSyncExternalStore } from "react";
import manifest from "../../helper/store-apps.json";
import type { StoreApp } from "../components/app-store/store";
import type { TerminalTab } from "../types";
import { connectionStorageKey, readStoredValue, removeStoredValue, watchStoredValue, writeStoredValue } from "../utils/appStorage";
import { WORKSPACE_SIDEBAR_TOOL_KEYS } from "../utils/workspaceTabs";
import type { WorkspaceSidebarView } from "./layout";

export type MenuKey = WorkspaceSidebarView | `app:${StoreApp["id"]}`;
export const menuPages = ["workspace", ...WORKSPACE_SIDEBAR_TOOL_KEYS, "system"] as const;
export const defaultMenu: MenuKey[] = ["workspace", "overview", "app-store", "site-certs", "docker", "system"];

export function appKey(id: StoreApp["id"]): MenuKey {
  // Docker already has a dedicated workspace, including before installation.
  return id === "docker" ? "docker" : `app:${id}`;
}

function validKey(key: unknown): key is MenuKey {
  if (typeof key !== "string") return false;
  if (!key.startsWith("app:")) return menuPages.some(page => page === key);
  const id = key.slice(4);
  return id !== "docker" && (Object.prototype.hasOwnProperty.call(manifest, id) || /^(?:tool|compose)-[a-z0-9][a-z0-9-]{0,39}$/.test(id));
}

export function normalizeMenu(value: unknown): MenuKey[] {
  if (!Array.isArray(value) || !value.some(validKey)) return defaultMenu;
  return [...new Set<MenuKey>(["workspace", ...value.filter(validKey)])];
}

export function splitMenu(pinned: readonly MenuKey[], apps: readonly StoreApp[]) {
  const ids = new Set(pinned);
  const visible = new Set<MenuKey>(menuPages);
  for (const app of apps) visible.add(appKey(app.id));
  return {
    primary: pinned.filter(key => visible.has(key)),
    more: menuPages.filter(key => !ids.has(key)),
    apps: apps.filter(app => app.id !== "docker" && !ids.has(appKey(app.id))),
  };
}

export type MenuDraft = { original: MenuKey[]; reset: boolean; keys?: MenuKey[] };

function sameOrder(a: MenuKey[], b: MenuKey[]) {
  return a.length === b.length && a.every((key, i) => b[i] === key);
}

// Reversing edits must keep the previous inheritance choice, including an explicit reset.
export function changeMenuDraft(edit: MenuDraft | undefined, pinned: MenuKey[], baseline: MenuKey[], keys?: MenuKey[]): MenuDraft | undefined {
  const original = edit?.original ?? pinned;
  const reset = !keys || !!edit?.reset;
  if (!keys || (reset && sameOrder(keys, baseline))) {
    return original === baseline ? undefined : { original, reset: true };
  }
  if (!reset && sameOrder(keys, original)) return undefined;
  return { original, reset, keys };
}

export function serverMenuScope({ connection, connectionId, id }: Pick<TerminalTab, "connection" | "connectionId" | "id">) {
  const savedId = connection?.id ?? connectionId;
  if (savedId) return `connection:${savedId}`;
  if (connection) {
    const { username, host, port } = connection;
    return connectionStorageKey("target", { username, host: host.toLowerCase(), port });
  }
  // A restored tab whose connection is no longer available has no durable identity.
  return `tab:${id}`;
}

const storage = "workspace-menu";
const cache = new Map<string, MenuKey[] | undefined>();
const listeners = new Set<() => void>();

function readMenu(key: string) {
  if (!cache.has(key)) {
    const value = readStoredValue<unknown>(key, null);
    cache.set(key, Array.isArray(value) && value.some(validKey) ? normalizeMenu(value) : undefined);
  }
  return cache.get(key);
}

// Only the shared default lives in Preferences. Keep each server's override
// and its identity intact, even when it happens to equal the previous default.
export function watchDefaultMenu() {
  return watchStoredValue(storage, value => {
    const next = normalizeMenu(value);
    const previous = cache.get(storage) ?? defaultMenu;
    if (previous === next || (previous !== defaultMenu && next !== defaultMenu && sameOrder(previous, next))) return;
    cache.set(storage, next === defaultMenu ? undefined : next);
    listeners.forEach(listener => listener());
  });
}

// Only explicit overrides have a server key. Inheriting servers share the live default snapshot.
export function menuFor(scope?: string): MenuKey[] {
  return (scope ? readMenu(`${storage}:${scope}`) : undefined) ?? readMenu(storage) ?? defaultMenu;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useMenuPreferences(scope?: string) {
  const getMenu = () => menuFor(scope);
  return useSyncExternalStore(subscribe, getMenu, getMenu);
}

export function saveMenu(pinned: readonly MenuKey[] | undefined, scope?: string) {
  const key = scope ? `${storage}:${scope}` : storage;
  const value = pinned ? normalizeMenu(pinned) : undefined;
  cache.set(key, value);
  const saved = scope?.startsWith("tab:") || (value ? writeStoredValue(key, value) : removeStoredValue(key));
  listeners.forEach(listener => listener());
  return saved;
}
