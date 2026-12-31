export const dockPanelLabels = {
  scripts: "脚本库",
  hosts: "host管理器",
  environment: "环境变量",
  "ssh-management": "SSH 管理",
  "server-settings": "服务器设置",
  cron: "Cron",
  tmux: "Tmux",
  overview: "概览",
  processes: "进程管理器",
  programs: "程序运行",
  "app-store": "应用商店",
  clusters: "集群",
  docker: "Docker",
  "port-forwards": "端口转发",
  "site-certs": "证书/网站",
} as const;

export type DockPanelKey = keyof typeof dockPanelLabels;
export const WORKSPACE_SIDEBAR_TOOL_KEYS = ["overview", "processes", "programs", "app-store", "clusters", "port-forwards", "site-certs", "docker"] as const;
export const SYSTEM_MANAGEMENT_PANEL_KEYS = ["server-settings", "cron", "hosts", "environment"] as const;
export const WORKSPACE_SIDEBAR_SYSTEM_KEYS = ["ssh-management", ...SYSTEM_MANAGEMENT_PANEL_KEYS] as const;
export type SidebarToolKey = (typeof WORKSPACE_SIDEBAR_TOOL_KEYS)[number];
export type SidebarSystemKey = (typeof WORKSPACE_SIDEBAR_SYSTEM_KEYS)[number];
type SidebarPanelKey = SidebarToolKey | SidebarSystemKey;
export type TabDockPanelKey = Exclude<DockPanelKey, SidebarPanelKey>;

export type DockSide = "left" | "right";
export type ExtraFilePanel = {
  id: string;
  side: DockSide;
};
export type WorkspaceAddKey = "files" | "terminal" | TabDockPanelKey;
export const WORKSPACE_RESIZER_WIDTH = 8;
const WORKSPACE_EDGE_SNAP_DISTANCE = 24;

const WORKSPACE_TAB_MIN_WIDTHS: Record<WorkspaceAddKey, number> = {
  files: 300,
  terminal: 420,
  scripts: 360,
  tmux: 360,
};

const LEFT_PRIMARY_ADD_KEYS: readonly WorkspaceAddKey[] = [
  "files", "scripts", "tmux",
];
const RIGHT_PRIMARY_ADD_KEYS: readonly WorkspaceAddKey[] = [
  "terminal",
];

export function isSidebarPanelKey(value: string): value is SidebarPanelKey {
  return WORKSPACE_SIDEBAR_TOOL_KEYS.some((key) => key === value) ||
    WORKSPACE_SIDEBAR_SYSTEM_KEYS.some((key) => key === value);
}

export function isTabDockPanelKey(value: string): value is TabDockPanelKey {
  return Object.prototype.hasOwnProperty.call(dockPanelLabels, value) && !isSidebarPanelKey(value);
}

export function isWorkspaceAddKey(value: string): value is WorkspaceAddKey {
  return value === "files" || value === "terminal" || isTabDockPanelKey(value);
}

export function dockPanelTabKey(key: DockPanelKey, tabId: string) {
  return `dock:${key}:${tabId}`;
}

export function workspaceItemKey(
  type: "files" | "terminal" | "dock",
  id?: string,
) {
  return type === "files" ? (id ? `files:${id}` : "files") : `${type}:${id}`;
}

export function filePanelTabKey(id?: string) {
  return workspaceItemKey("files", id);
}

export function workspaceSplitWidths(
  fileWorkspaceSide: DockSide,
  expanded: boolean,
  leftMinWidth = WORKSPACE_TAB_MIN_WIDTHS.files,
  rightMinWidth = WORKSPACE_TAB_MIN_WIDTHS.terminal,
) {
  const fileMinWidth = fileWorkspaceSide === "left" ? leftMinWidth : rightMinWidth;
  const otherMinWidth = fileWorkspaceSide === "left" ? rightMinWidth : leftMinWidth;
  const preferred = `var(--workspace-drag-width, var(--file-panel-width, ${expanded ? 960 : 320}px))`;
  const file = `max(${fileMinWidth}px, min(${preferred}, calc(100% - ${WORKSPACE_RESIZER_WIDTH + otherMinWidth}px)))`;
  const other = `max(${otherMinWidth}px, calc(100% - ${WORKSPACE_RESIZER_WIDTH}px - ${file}))`;
  return fileWorkspaceSide === "left" ? { left: file, right: other } : { left: other, right: file };
}

export function workspaceFullscreenAtPosition(position: number, width: number): DockSide | undefined {
  if (position <= WORKSPACE_EDGE_SNAP_DISTANCE) return "right";
  if (width - position <= WORKSPACE_EDGE_SNAP_DISTANCE) return "left";
  return undefined;
}

export function workspaceFullscreenAfterOpeningSide(
  current: DockSide | undefined,
  openedSide: DockSide,
): DockSide | undefined {
  if (!current || current === openedSide) {
    return current;
  }
  return undefined;
}

export function workspaceAddMenuItems(primarySide: DockSide) {
  const menuItem = (key: WorkspaceAddKey) => ({
    key, label: key === "files" ? "文件管理器" : key === "terminal" ? "终端" : dockPanelLabels[key],
  });
  const left = LEFT_PRIMARY_ADD_KEYS.map(menuItem);
  const right = RIGHT_PRIMARY_ADD_KEYS.map(menuItem);
  const divider = { type: "divider" as const };
  return primarySide === "left" ? [...left, divider, ...right] : [...right, divider, ...left];
}

export function scriptTargetTerminalPaneId(
  scriptSide: DockSide,
  leftActiveKey: string | undefined,
  rightActiveKey: string | undefined,
  terminalPaneIds: readonly string[],
) {
  const targetActiveKey = scriptSide === "left" ? rightActiveKey : leftActiveKey;
  return targetActiveKey && terminalPaneIds.includes(targetActiveKey)
    ? targetActiveKey
    : null;
}

export function workspaceTabMinWidth(tabKey: string | undefined, tabId: string) {
  const addKey = workspaceAddKeyFromTabKey(tabKey, tabId);
  return addKey
    ? WORKSPACE_TAB_MIN_WIDTHS[addKey]
    : WORKSPACE_TAB_MIN_WIDTHS.terminal;
}

function workspaceAddKeyFromTabKey(
  tabKey: string | undefined,
  tabId: string,
): WorkspaceAddKey | null {
  if (!tabKey) {
    return null;
  }
  if (tabKey === "files" || tabKey.startsWith("files:")) {
    return "files";
  }
  if (isTabDockPanelKey(tabKey)) {
    return tabKey;
  }
  const suffix = `:${tabId}`;
  if (tabKey.startsWith("dock:") && tabKey.endsWith(suffix)) {
    const key = tabKey.slice("dock:".length, -suffix.length);
    return isTabDockPanelKey(key) ? key : null;
  }
  return "terminal";
}

export function clampWorkspaceFilePanelWidth(
  requestedWidth: number,
  workspaceWidth: number | undefined,
  fileWorkspaceSide: DockSide,
  leftMinWidth: number,
  rightMinWidth: number,
) {
  const fileMinWidth =
    fileWorkspaceSide === "left" ? leftMinWidth : rightMinWidth;
  const otherMinWidth =
    fileWorkspaceSide === "left" ? rightMinWidth : leftMinWidth;
  const availableMax =
    workspaceWidth && Number.isFinite(workspaceWidth)
      ? Math.max(fileMinWidth, workspaceWidth - WORKSPACE_RESIZER_WIDTH - otherMinWidth)
      : Number.POSITIVE_INFINITY;
  return Math.min(
    Math.max(requestedWidth, fileMinWidth),
    availableMax,
  );
}
