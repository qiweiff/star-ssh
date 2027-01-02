import { tr } from "../i18n";
import type { SavedConnection, TerminalTab } from "../types";
import { TerminalOutput } from "../utils/terminalOutput";
import { connectionTarget } from "../utils/terminalSessions";

export const readyOutput = () => "\u001b[32m" + tr("star-ssh 已就绪。") + "\u001b[0m\r\n";
export const reconnectHint = () => tr("重新进入此终端标签页可重试。");

export function missingConnectionOutput(connectionId?: string) {
  const reason = connectionId ? tr("连接配置已删除或不可用。") : tr("此终端没有已保存的连接配置。");
  return "\u001b[33m" + tr("{0}点击页面标题栏最右侧的「重新填写连接」按钮。", reason) + "\u001b[0m\r\n";
}

type PaneName = {
  title: string;
  path?: string;
  // Positive for a default shell, zero for an explicit title, absent on older workspaces.
  shellNumber?: number;
};

export type StoredTerminalWorkspace = {
  activeTabId: string;
  tabs: Array<{
    id: string;
    title: string;
    target: string;
    connectionId?: string;
    activeTerminalPaneId: string;
    terminalPanes: Array<PaneName & {
      id: string;
      pathTarget?: string;
    }>;
  }>;
};

function defaultShellNumber({ title, path, shellNumber }: PaneName) {
  if (shellNumber !== undefined) return Number.isSafeInteger(shellNumber) && shellNumber > 0 ? shellNumber : 0;
  // The original Chinese client stored generated labels directly. Renames live in layout.titles.
  if (path === undefined && /^终端$/.test(title)) return 1;
  const match = path === "." && /^终端 ([1-9]\d*)$/.exec(title);
  const number = match ? Number(match[1]) : 0;
  return Number.isSafeInteger(number) && number >= 2 ? number : 0;
}

export function terminalPaneTitle(pane: PaneName) {
  const number = defaultShellNumber(pane);
  if (!number) return pane.title;
  return number === 1 ? tr("终端") : tr("终端 {0}", number);
}

// Name default shells once, so closing or dragging a tab never renumbers the others.
export function numberDefaultTerminals<T extends PaneName>(panes: T[]): T[] {
  const unnamed = (pane: T) => pane.title === "." && pane.shellNumber === undefined;
  if (!panes.some(unnamed)) return panes;
  const used = new Set(panes.map(defaultShellNumber));
  const titles = new Set(panes.map((pane) => pane.title));
  let next = 2;
  return panes.map((pane) => {
    if (!unnamed(pane)) return pane;
    while (used.has(next) || titles.has(tr("终端 {0}", next))) next++;
    return { ...pane, title: tr("终端 {0}", next), shellNumber: next++ };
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
        shellNumber: defaultShellNumber(pane),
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
      terminalPanes: numberDefaultTerminals(tab.terminalPanes).map((pane) => ({
        id: pane.id,
        title: pane.title,
        shellNumber: defaultShellNumber(pane),
        // Keep the original endpoint even if another pane reconnects first.
        connection,
        path: connection && pane.pathTarget === connectionTarget(connection) ? pane.path : undefined,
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
