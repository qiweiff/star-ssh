import type { SavedConnection, TerminalTab } from "../types";
import { TerminalOutput } from "../utils/terminalOutput";
import { connectionTarget } from "../utils/terminalSessions";

export const readyOutput = "\u001b[32mstar-ssh 已就绪。\u001b[0m\r\n";
export const reconnectHint = "重新进入此终端标签页可重试。";

export function missingConnectionOutput(connectionId?: string) {
  const reason = connectionId ? "连接配置已删除或不可用。" : "此终端没有已保存的连接配置。";
  return `\u001b[33m${reason}点击页面标题栏最右侧的「重新填写连接」按钮。\u001b[0m\r\n`;
}

export type StoredTerminalWorkspace = {
  activeTabId: string;
  tabs: Array<{
    id: string;
    title: string;
    target: string;
    connectionId?: string;
    activeTerminalPaneId: string;
    terminalPanes: Array<{
      id: string;
      title: string;
      path?: string;
      pathTarget?: string;
    }>;
  }>;
};

// Name default shells once, so closing or dragging a tab never renumbers the others.
export function numberDefaultTerminals<T extends { title: string }>(panes: T[]): T[] {
  if (!panes.some((pane) => pane.title === ".")) return panes;
  const used = new Set(panes.map((pane) => pane.title));
  let next = 2;
  return panes.map((pane) => {
    if (pane.title !== ".") return pane;
    while (used.has(`终端 ${next}`)) next++;
    return { ...pane, title: `终端 ${next++}` };
  });
}

export function terminalWorkspaceSnapshot(activeTabId: string, tabs: TerminalTab[]): StoredTerminalWorkspace {
  return {
    activeTabId,
    tabs: tabs.map((tab) => ({
      id: tab.id,
      title: tab.title,
      target: tab.target,
      connectionId: tab.connection?.id ?? tab.connectionId,
      activeTerminalPaneId: tab.activeTerminalPaneId,
      terminalPanes: tab.terminalPanes.map((pane) => ({
        id: pane.id,
        title: pane.title,
        path: pane.path,
        pathTarget: pane.path && pane.connection ? connectionTarget(pane.connection) : undefined,
      })),
    })),
  };
}

export function restoreTerminalWorkspace(
  stored: StoredTerminalWorkspace | null,
  savedConnections: SavedConnection[],
) {
  if (!Array.isArray(stored?.tabs)) return;
  const validTabs = stored.tabs.filter((tab) =>
    tab && typeof tab.id === "string" && typeof tab.title === "string" &&
    typeof tab.target === "string" && tab.target && Array.isArray(tab.terminalPanes) &&
    tab.terminalPanes.length > 0 && tab.terminalPanes.every((pane) =>
      pane && typeof pane.id === "string" && typeof pane.title === "string") &&
    tab.terminalPanes.some((pane) => pane.id === tab.activeTerminalPaneId),
  );
  if (!validTabs.length) return;
  const connectionMap = new Map(savedConnections.map((item) => [item.id, item]));
  const restoredTabs: TerminalTab[] = validTabs.map((tab) => {
    const connection = tab.connectionId ? connectionMap.get(tab.connectionId) : undefined;
    const output = connection ? "" : missingConnectionOutput(tab.connectionId);
    return {
      id: tab.id,
      title: tab.title,
      target: tab.target,
      connection,
      connectionId: tab.connectionId,
      activeTerminalPaneId: tab.activeTerminalPaneId,
      terminalPanes: numberDefaultTerminals(tab.terminalPanes).map(({ id, title, path, pathTarget }) => ({
        id,
        title,
        // Keep the original endpoint even if another pane reconnects first.
        connection,
        path: connection && pathTarget === connectionTarget(connection) ? path : undefined,
        sessionId: null,
        connecting: false,
        output: new TerminalOutput(output),
      })),
    };
  });
  const maxTabId = validTabs.reduce(
    (max, tab) => Math.max(max, Number(tab.id.match(/tab-(\d+)/)?.[1] ?? 0)),
    0,
  );
  const maxPaneId = restoredTabs
    .flatMap((tab) => tab.terminalPanes)
    .reduce((max, pane) => Math.max(max, Number(pane.id.match(/pane-(\d+)/)?.[1] ?? 0)), 0);
  const selected = restoredTabs.find((tab) => tab.id === stored.activeTabId);
  return {
    tabs: restoredTabs,
    activeTabId: selected?.id ?? restoredTabs[0]?.id ?? "",
    nextTabId: maxTabId + 1,
    nextPaneId: maxPaneId + 1,
  };
}
