import type { RemoteFileManagerSnapshot } from "../components/RemoteFileManager";
import {
  dockPanelTabKey,
  filePanelTabKey,
  WORKSPACE_SIDEBAR_SYSTEM_KEYS,
  workspaceFullscreenAfterOpeningSide,
  workspaceItemKey,
  type DockSide,
  type ExtraFilePanel,
  type SidebarSystemKey,
  type SidebarToolKey,
  type TabDockPanelKey,
} from "../utils/workspaceTabs";

type WorkspaceSidebarPage = SidebarToolKey | "system";
export type WorkspaceSidebarView = WorkspaceSidebarPage | "workspace";
export type EditorMode = "split" | "expanded" | "focus";
export type WorkspaceNavigation = {
  view: WorkspaceSidebarView;
  editor?: EditorMode;
  scriptPaneId?: string;
  systemPage: SidebarSystemKey;
  opened: readonly WorkspaceSidebarPage[];
  previousPage?: WorkspaceSidebarPage;
};

export type WorkspaceLayout = {
  navigation: WorkspaceNavigation;
  fileSide: DockSide;
  extraFiles: ExtraFilePanel[];
  leftPaneIds: string[];
  docks: Record<DockSide, TabDockPanelKey[]>;
  active: Partial<Record<DockSide, string>>;
  order: Partial<Record<DockSide, string[]>>;
  titles: Record<string, string>;
  snapshots: Record<string, RemoteFileManagerSnapshot>;
  expandedFile?: string;
  fullscreen?: DockSide;
};

export const defaultLayout: WorkspaceLayout = {
  navigation: { view: "workspace", systemPage: WORKSPACE_SIDEBAR_SYSTEM_KEYS[0], opened: [] },
  fileSide: "left",
  extraFiles: [],
  leftPaneIds: [],
  docks: { left: [], right: [] },
  active: {},
  order: {},
  titles: {},
  snapshots: {},
};

export type WorkspacePanel =
  | { kind: "files"; id?: string }
  | { kind: "dock"; id: TabDockPanelKey }
  | { kind: "terminal"; id: string };

export type DropPosition = { targetKey?: string; after?: boolean };

export function panelKey(panel: WorkspacePanel, tabId: string, side: DockSide) {
  switch (panel.kind) {
    case "files":
      return filePanelTabKey(panel.id);
    case "terminal":
      return panel.id;
    case "dock":
      return side === "left" ? panel.id : dockPanelTabKey(panel.id, tabId);
  }
}

export function orderKey(panel: WorkspacePanel) {
  return workspaceItemKey(panel.kind, panel.id);
}

export function expandedFileSide(layout: WorkspaceLayout): DockSide {
  const extra = layout.extraFiles.find((file) => filePanelTabKey(file.id) === layout.expandedFile);
  return extra?.side ?? layout.fileSide;
}

export function panelsOnSide(
  layout: WorkspaceLayout,
  paneIds: readonly string[],
  side: DockSide,
): WorkspacePanel[] {
  const files: WorkspacePanel[] = layout.extraFiles
    .filter((file) => file.side === side)
    .map(({ id }) => ({ kind: "files", id }));
  if (layout.fileSide === side) files.unshift({ kind: "files" });
  const docks: WorkspacePanel[] = layout.docks[side].map((id) => ({ kind: "dock", id }));
  const terminals: WorkspacePanel[] = (
    side === "left"
      ? layout.leftPaneIds.filter((id) => paneIds.includes(id))
      : paneIds.filter((id) => !layout.leftPaneIds.includes(id))
  ).map((id) => ({ kind: "terminal", id }));
  const panels = side === "left" ? [...files, ...docks, ...terminals] : [...files, ...terminals, ...docks];
  const order = layout.order[side] ?? [];
  const rank = new Map(order.map((key, index) => [key, index]));
  return panels.sort(
    (a, b) => (rank.get(orderKey(a)) ?? order.length) - (rank.get(orderKey(b)) ?? order.length),
  );
}

export function activePanelKey(
  layout: WorkspaceLayout,
  side: DockSide,
  panels: WorkspacePanel[],
  tabId: string,
  activePaneId: string,
  paneIds: readonly string[],
) {
  const candidate = layout.active[side] ?? (side === "right" ? activePaneId : undefined);
  if (panels.some((panel) => panelKey(panel, tabId, side) === candidate)) return candidate;
  // Prefer a terminal when removing the active right-hand panel.
  if (side === "right") {
    const terminal = paneIds.find((id) => !layout.leftPaneIds.includes(id));
    if (terminal) return terminal;
    if (layout.fileSide === side) return filePanelTabKey();
    const file = layout.extraFiles.find((item) => item.side === side);
    if (file) return filePanelTabKey(file.id);
    const dock = layout.docks[side][0];
    if (dock) return dockPanelTabKey(dock, tabId);
  }
  const first = panels[0];
  return first ? panelKey(first, tabId, side) : undefined;
}

export function selectWorkspaceView(layout: WorkspaceLayout, view: WorkspaceSidebarView): WorkspaceLayout {
  const previous = layout.navigation;
  if (previous.view === view) return layout;
  const opened = view === "workspace" || previous.opened.includes(view) ? previous.opened : [...previous.opened, view];
  return {
    ...layout,
    navigation: { ...previous, view, opened, previousPage: previous.view === "workspace" ? undefined : previous.view },
  };
}

export function selectWorkspaceSystemPage(layout: WorkspaceLayout, systemPage: SidebarSystemKey): WorkspaceLayout {
  const next = selectWorkspaceView(layout, "system");
  if (next.navigation.systemPage === systemPage) return next;
  return { ...next, navigation: { ...next.navigation, systemPage } };
}

export function activatePanel(layout: WorkspaceLayout, side: DockSide, key: string): WorkspaceLayout {
  const next = selectWorkspaceView(layout, "workspace");
  const { editor } = next.navigation;
  // Opening a terminal, Tmux session or file panel must reveal its destination.
  const reveal = editor === "focus" || (editor === "expanded" && side !== layout.fileSide);
  return {
    ...next,
    navigation: reveal ? { ...next.navigation, editor: "split" } : next.navigation,
    active: { ...layout.active, [side]: key },
    fullscreen: workspaceFullscreenAfterOpeningSide(layout.fullscreen, side),
  };
}

export function showWorkspaceEditor(layout: WorkspaceLayout, mode: EditorMode = "split"): WorkspaceLayout {
  const next = selectWorkspaceView(layout, "workspace");
  return {
    ...next,
    expandedFile: undefined,
    fullscreen: next.fullscreen === next.fileSide ? undefined : next.fullscreen,
    navigation: { ...next.navigation, editor: mode },
  };
}

function insertAtDrop<T>(items: readonly T[], item: T, target?: T, after = false) {
  const next = items.filter((value) => value !== item);
  const index = target === undefined ? -1 : next.indexOf(target);
  next.splice(index < 0 ? next.length : index + Number(after), 0, item);
  return next;
}

// Membership, selection and the mixed file/dock/terminal order change together.
export function placePanel(
  layout: WorkspaceLayout,
  tabId: string,
  paneIds: readonly string[],
  panel: WorkspacePanel,
  side: DockSide,
  position?: DropPosition,
): WorkspaceLayout {
  const other = side === "left" ? "right" : "left";
  const key = orderKey(panel);
  const active = { ...layout.active };
  if (active[other] === panelKey(panel, tabId, other)) delete active[other];
  const next = activatePanel({ ...layout, active }, side, panelKey(panel, tabId, side));
  switch (panel.kind) {
    case "files":
      if (!panel.id) next.fileSide = side;
      else if (layout.extraFiles.some((file) => file.id === panel.id)) {
        next.extraFiles = layout.extraFiles.map((file) => (file.id === panel.id ? { ...file, side } : file));
      } else {
        next.extraFiles = [...layout.extraFiles, { id: panel.id, side }];
      }
      break;
    case "terminal": {
      const otherIds = layout.leftPaneIds.filter((id) => id !== panel.id);
      next.leftPaneIds = side === "left" ? [...otherIds, panel.id] : otherIds;
      break;
    }
    case "dock":
      next.docks = {
        ...layout.docks,
        [side]: [...layout.docks[side].filter((id) => id !== panel.id), panel.id],
        [other]: layout.docks[other].filter((id) => id !== panel.id),
      };
      break;
  }
  next.order = { ...layout.order };
  if (next.order[other]) next.order[other] = next.order[other]?.filter((id) => id !== key);
  if (position) {
    const before = panelsOnSide(layout, paneIds, side).map(orderKey);
    next.order[side] = insertAtDrop(before, key, position.targetKey, position.after);
  }
  return next;
}

export function showScriptLibrary(layout: WorkspaceLayout, paneId: string) {
  const side = layout.leftPaneIds.includes(paneId) ? "left" : "right";
  const next = activatePanel({ ...layout, expandedFile: undefined }, side, paneId);
  return { ...next, navigation: { ...next.navigation, scriptPaneId: paneId } };
}

export function hideScriptLibrary(layout: WorkspaceLayout, paneId: string) {
  if (layout.navigation.scriptPaneId !== paneId) return layout;
  return { ...layout, navigation: { ...layout.navigation, scriptPaneId: undefined } };
}

export function removePanel(layout: WorkspaceLayout, tabId: string, panel: WorkspacePanel): WorkspaceLayout {
  if (panel.kind === "files" && !panel.id) return layout;
  const key = orderKey(panel);
  const next = {
    ...layout,
    active: { ...layout.active },
    order: { ...layout.order },
    titles: { ...layout.titles },
  };
  delete next.titles[key];
  for (const side of ["left", "right"] as const) {
    if (next.active[side] === panelKey(panel, tabId, side)) delete next.active[side];
    if (next.order[side]) next.order[side] = next.order[side]?.filter((id) => id !== key);
  }
  switch (panel.kind) {
    case "files":
      next.extraFiles = layout.extraFiles.filter((file) => file.id !== panel.id);
      next.snapshots = { ...layout.snapshots };
      delete next.snapshots[key];
      if (layout.expandedFile === key) next.expandedFile = undefined;
      break;
    case "terminal":
      next.leftPaneIds = layout.leftPaneIds.filter((id) => id !== panel.id);
      break;
    case "dock":
      next.docks = {
        left: layout.docks.left.filter((id) => id !== panel.id),
        right: layout.docks.right.filter((id) => id !== panel.id),
      };
      break;
  }
  return next;
}
