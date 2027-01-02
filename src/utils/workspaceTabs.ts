import { tr } from "../i18n";
export const dockPanelLabels = {
  get hosts() { return tr("host管理器"); },
  get environment() { return tr("环境变量"); },
  get "ssh-management"() { return tr("SSH 管理"); },
  get "server-settings"() { return tr("服务器设置"); },
  cron: "Cron",
  tmux: "Tmux",
  get overview() { return tr("概览"); },
  get processes() { return tr("进程管理器"); },
  get programs() { return tr("程序运行"); },
  get "app-store"() { return tr("应用商店"); },
  get clusters() { return tr("集群"); },
  docker: "Docker",
  get "port-forwards"() { return tr("端口转发"); },
  get "site-certs"() { return tr("证书/网站"); },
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
  tmux: 360,
};

const LEFT_PRIMARY_ADD_KEYS: readonly WorkspaceAddKey[] = [
  "files", "tmux",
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
    key, label: key === "files" ? tr("文件管理器") : key === "terminal" ? tr("终端") : dockPanelLabels[key],
  });
  const left = LEFT_PRIMARY_ADD_KEYS.map(menuItem);
  const right = RIGHT_PRIMARY_ADD_KEYS.map(menuItem);
  const divider = { type: "divider" as const };
  return primarySide === "left" ? [...left, divider, ...right] : [...right, divider, ...left];
}

export function workspaceTabMinWidth(tabKey: string | undefined, tabId: string) {
  const kind = workspaceTabKind(tabKey, tabId);
  return kind
    ? WORKSPACE_TAB_MIN_WIDTHS[kind]
    : WORKSPACE_TAB_MIN_WIDTHS.terminal;
}

function workspaceTabKind(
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
