import type { RemoteFileManagerSnapshot } from "../components/RemoteFileManager";
import { isTabDockPanelKey, type DockSide } from "../utils/workspaceTabs";
import { defaultLayout, type WorkspaceLayout } from "./layout";

type Table<T> = Record<string, T>;
type StoredPath = Pick<RemoteFileManagerSnapshot, "connectionKey" | "path" | "pathInput" | "manualLoadEnabled">;
type StoredLayout = Omit<WorkspaceLayout, "navigation" | "snapshots"> & { snapshots: Table<StoredPath> };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((item) => typeof item === "string"))] : [];
}

function isSide(value: unknown): value is DockSide {
  return value === "left" || value === "right";
}

// Persist panel paths, never directory listings, selections or open sidebar pages.
export function encodeLayout(layouts: Table<WorkspaceLayout>): Table<StoredLayout> {
  return Object.fromEntries(Object.entries(layouts).map(([id, { navigation: _, snapshots, ...layout }]) => [
    id, {
      ...layout,
      snapshots: Object.fromEntries(Object.entries(snapshots)
        .filter(([, file]) => file.connectionKey)
        .map(([key, { connectionKey, path, pathInput, manualLoadEnabled }]) =>
          [key, { connectionKey, path, pathInput, manualLoadEnabled }])),
    },
  ]));
}

function restoreSnapshots(value: unknown): Table<RemoteFileManagerSnapshot> {
  const snapshots: Table<RemoteFileManagerSnapshot> = {};
  if (!isRecord(value)) return snapshots;
  for (const [key, file] of Object.entries(value)) {
    if (!isRecord(file)) continue;
    const { connectionKey, path, pathInput, manualLoadEnabled } = file;
    if (typeof connectionKey !== "string" || !connectionKey || typeof path !== "string"
      || typeof pathInput !== "string" || typeof manualLoadEnabled !== "boolean") continue;
    snapshots[key] = {
      connectionKey, path, pathInput, manualLoadEnabled,
      files: [], expandedRowKeys: [], selectedPaths: [], lastSelectedPath: null, loaded: false,
    };
  }
  return snapshots;
}

export function decodeLayout(value: unknown): Table<WorkspaceLayout> {
  const layouts: Table<WorkspaceLayout> = {};
  if (!isRecord(value)) return layouts;
  for (const [id, layout] of Object.entries(value)) {
    if (!isRecord(layout) || !isSide(layout.fileSide) || !Array.isArray(layout.extraFiles)
      || !isRecord(layout.docks) || !isRecord(layout.active) || !isRecord(layout.order)
      || !isRecord(layout.titles) || !isRecord(layout.snapshots)) continue;
    const { active, docks, order } = layout;
    layouts[id] = {
      ...defaultLayout,
      fileSide: layout.fileSide,
      extraFiles: layout.extraFiles.filter((file) => file && typeof file.id === "string" && isSide(file.side)),
      leftPaneIds: stringList(layout.leftPaneIds),
      docks: {
        left: stringList(docks.left).filter(isTabDockPanelKey),
        right: stringList(docks.right).filter(isTabDockPanelKey),
      },
      active: {
        left: typeof active.left === "string" ? active.left : undefined,
        right: typeof active.right === "string" ? active.right : undefined,
      },
      order: {
        left: Array.isArray(order.left) ? stringList(order.left) : undefined,
        right: Array.isArray(order.right) ? stringList(order.right) : undefined,
      },
      expandedFile: typeof layout.expandedFile === "string" ? layout.expandedFile : undefined,
      fullscreen: isSide(layout.fullscreen) ? layout.fullscreen : undefined,
      titles: Object.fromEntries(Object.entries(layout.titles)
        .filter((entry): entry is [string, string] => typeof entry[1] === "string")),
      snapshots: restoreSnapshots(layout.snapshots),
    };
  }
  return layouts;
}
