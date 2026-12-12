import type { RemoteFileManagerSnapshot } from "../components/RemoteFileManager";
import {
  dockPanelTabKey,
  isSidebarPanelKey,
  isTabDockPanelKey,
  workspaceItemKey,
  WORKSPACE_SIDEBAR_SYSTEM_KEYS,
  WORKSPACE_SIDEBAR_TOOL_KEYS,
  type DockSide,
  type ExtraFilePanel,
} from "../utils/workspaceTabs";
import { defaultLayout, expandedFileSide, type WorkspaceLayout } from "./layout";

type Table<T> = Record<string, T>;
const sidebarPanelKeys = [...WORKSPACE_SIDEBAR_TOOL_KEYS, ...WORKSPACE_SIDEBAR_SYSTEM_KEYS];
const sidebarOrderKeys = new Set(sidebarPanelKeys.map((key) => workspaceItemKey("dock", key)));

type StoredLayout = {
  fileWorkspaceSidesByTabId: Table<DockSide>;
  extraFilePanelsByTabId: Table<ExtraFilePanel[]>;
  leftTerminalPaneIdsByTabId: Table<string[]>;
  leftDockPanelsByTabId: Table<string[]>;
  rightDockPanelsByTabId: Table<string[]>;
  leftActiveKeys: Table<string>;
  rightActiveKeys: Table<string>;
  workspaceOrdersByTabId: Table<WorkspaceLayout["order"]>;
  expandedFilePanelKeysByTabId: Table<string>;
  expandedFilePanelSidesByTabId: Table<DockSide>;
  workspaceFullscreenSidesByTabId: Table<DockSide>;
  workspaceTabTitlesByKey: Table<string>;
  fileManagerSnapshots: Table<RemoteFileManagerSnapshot>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((item) => typeof item === "string"))] : [];
}

function isSide(value: unknown): value is DockSide {
  return value === "left" || value === "right";
}

function unpackScoped<T>(table?: Table<T>) {
  const result = new Map<string, Table<T>>();
  for (const [key, value] of Object.entries(table ?? {})) {
    const colon = key.indexOf(":");
    if (colon < 1) continue;
    const tabId = key.slice(0, colon);
    const group = result.get(tabId) ?? (Object.create(null) as Table<T>);
    group[key.slice(colon + 1)] = value;
    result.set(tabId, group);
  }
  return result;
}

function pathSnapshot(snapshot: RemoteFileManagerSnapshot): RemoteFileManagerSnapshot {
  return {
    ...snapshot,
    files: [],
    expandedRowKeys: [],
    selectedPaths: [],
    lastSelectedPath: null,
    loaded: false,
  };
}

// Keep the original on-disk keys so layouts can round-trip across desktop versions.
export function decodeLayout(value: unknown): Table<WorkspaceLayout> {
  if (!isRecord(value)) return {};
  const { workspaceTabTitlesByKey, fileManagerSnapshots, ...columns } = value as Partial<StoredLayout>;
  const titles = unpackScoped(workspaceTabTitlesByKey);
  const snapshots = unpackScoped(fileManagerSnapshots);
  const ids = new Set([...titles.keys(), ...snapshots.keys()]);
  for (const column of Object.values(columns)) {
    if (isRecord(column)) Object.keys(column).forEach((id) => ids.add(id));
  }
  return Object.fromEntries(
    [...ids].map((id) => {
      const files = columns.extraFilePanelsByTabId?.[id];
      const order = columns.workspaceOrdersByTabId?.[id];
      const fullscreen = columns.workspaceFullscreenSidesByTabId?.[id];
      const side = columns.fileWorkspaceSidesByTabId?.[id];
      const left = columns.leftActiveKeys?.[id];
      const right = columns.rightActiveKeys?.[id];
      const sidebarRightKeys = sidebarPanelKeys.map((key) => dockPanelTabKey(key, id));
      const expandedFile = columns.expandedFilePanelKeysByTabId?.[id];
      const layout: WorkspaceLayout = {
        ...defaultLayout,
        fileSide: isSide(side) ? side : "left",
        extraFiles: Array.isArray(files)
          ? files.filter((file) => file && typeof file.id === "string" && isSide(file.side))
          : [],
        leftPaneIds: stringList(columns.leftTerminalPaneIdsByTabId?.[id]),
        docks: {
          left: stringList(columns.leftDockPanelsByTabId?.[id]).filter(isTabDockPanelKey),
          right: stringList(columns.rightDockPanelsByTabId?.[id]).filter(isTabDockPanelKey),
        },
        active: {
          left: typeof left === "string" && !isSidebarPanelKey(left) ? left : undefined,
          right: typeof right === "string" && !sidebarRightKeys.includes(right) ? right : undefined,
        },
        order: {
          left: stringList(order?.left).filter((key) => !sidebarOrderKeys.has(key)),
          right: stringList(order?.right).filter((key) => !sidebarOrderKeys.has(key)),
        },
        expandedFile: typeof expandedFile === "string" ? expandedFile : undefined,
        fullscreen: isSide(fullscreen) ? fullscreen : undefined,
        titles: Object.fromEntries(
          Object.entries(titles.get(id) ?? {})
            .filter(([key, title]) => typeof title === "string" && !sidebarOrderKeys.has(key)),
        ),
        snapshots: Object.fromEntries(
          Object.entries(snapshots.get(id) ?? {})
            .filter(([, file]) => file && typeof file.path === "string" && typeof file.pathInput === "string")
            .map(([key, file]) => [key, pathSnapshot(file)]),
        ),
      };
      return [id, layout];
    }),
  );
}

export function encodeLayout(layouts: Table<WorkspaceLayout>): StoredLayout {
  const stored: StoredLayout = {
    fileWorkspaceSidesByTabId: {},
    extraFilePanelsByTabId: {},
    leftTerminalPaneIdsByTabId: {},
    leftDockPanelsByTabId: {},
    rightDockPanelsByTabId: {},
    leftActiveKeys: {},
    rightActiveKeys: {},
    workspaceOrdersByTabId: {},
    expandedFilePanelKeysByTabId: {},
    expandedFilePanelSidesByTabId: {},
    workspaceFullscreenSidesByTabId: {},
    workspaceTabTitlesByKey: {},
    fileManagerSnapshots: {},
  };
  for (const [id, layout] of Object.entries(layouts)) {
    stored.fileWorkspaceSidesByTabId[id] = layout.fileSide;
    stored.extraFilePanelsByTabId[id] = layout.extraFiles;
    stored.leftTerminalPaneIdsByTabId[id] = layout.leftPaneIds;
    stored.leftDockPanelsByTabId[id] = layout.docks.left;
    stored.rightDockPanelsByTabId[id] = layout.docks.right;
    stored.workspaceOrdersByTabId[id] = layout.order;
    if (layout.active.left) stored.leftActiveKeys[id] = layout.active.left;
    if (layout.active.right) stored.rightActiveKeys[id] = layout.active.right;
    if (layout.expandedFile) {
      stored.expandedFilePanelKeysByTabId[id] = layout.expandedFile;
      stored.expandedFilePanelSidesByTabId[id] = expandedFileSide(layout);
    }
    if (layout.fullscreen) stored.workspaceFullscreenSidesByTabId[id] = layout.fullscreen;
    for (const [key, title] of Object.entries(layout.titles))
      stored.workspaceTabTitlesByKey[`${id}:${key}`] = title;
    for (const [key, file] of Object.entries(layout.snapshots))
      stored.fileManagerSnapshots[`${id}:${key}`] = pathSnapshot(file);
  }
  return stored;
}
