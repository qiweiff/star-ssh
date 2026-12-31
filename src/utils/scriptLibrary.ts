import type { ScriptLibraryItem, TerminalPane } from "../types";

export function retainScriptDrafts(drafts: Map<string, string>, panes: readonly Pick<TerminalPane, "sessionId">[]) {
  if (!drafts.size) return drafts;
  const live = new Set(panes.map((pane) => pane.sessionId));
  const remaining = new Map([...drafts].filter(([id]) => live.has(id)));
  return remaining.size === drafts.size ? drafts : remaining;
}

export function orderScripts(items: readonly ScriptLibraryItem[] = [], favorites: readonly string[] = []) {
  const pinned = new Set(favorites);
  return [...items].sort((a, b) =>
    Number(pinned.has(b.id)) - Number(pinned.has(a.id)) || a.sortOrder - b.sortOrder || b.createdAt - a.createdAt);
}

export function selectedScript(items: readonly ScriptLibraryItem[], selected?: ScriptLibraryItem) {
  // A sync can update or delete a script while the user is reading its preview.
  return selected && items.find((item) =>
    item.id === selected.id && item.content === selected.content && item.name === selected.name);
}

export function scriptLines(content: string) {
  return content.split(/\r\n?|\n/);
}

// Newlines and terminal control sequences can submit input even without an added Enter.
export function needsScriptDraft(content: string) {
  return /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(content) || /^\^[CDZ]$/.test(content);
}

export function needsScriptPreview(content: string) {
  return needsScriptDraft(content) || content.length > 20;
}
