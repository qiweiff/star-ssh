import type { RemoteFileEntry } from "../types";
import { normalizeRemotePath, parentRemotePath, remotePathsEqual } from "./remoteFiles";

export type RemoteFileNode = RemoteFileEntry & {
  childNodes?: RemoteFileNode[];
  loadingChildren?: boolean;
};

export type VisibleRemoteFileNode = RemoteFileNode & {
  depth: number;
};

export function toFileNodes(items: RemoteFileEntry[]): RemoteFileNode[] {
  return items.map((item) => ({ ...item }));
}

function remotePathDepth(path: string) {
  const normalized = normalizeRemotePath(path);
  if (!normalized || normalized === "/" || normalized === ".") {
    return 0;
  }
  return normalized.split("/").filter(Boolean).length;
}

/**
 * Apply a fresh directory listing without dropping already-loaded descendants.
 *
 * Expanded folders keep their open keys in the UI. Replacing `childNodes` with
 * a flat listing is what makes those folders look empty after create/refresh.
 * Matching existing directories by path keeps nested trees intact; new entries
 * appear, removed entries disappear.
 */
export function mergeFileNodes(
  previous: RemoteFileNode[] | undefined,
  listing: RemoteFileEntry[],
): RemoteFileNode[] {
  const previousByPath = new Map<string, RemoteFileNode>();
  for (const item of previous ?? []) {
    previousByPath.set(normalizeRemotePath(item.path), item);
  }

  return listing.map((item) => {
    const existing = previousByPath.get(normalizeRemotePath(item.path));
    if (!existing || existing.kind !== "directory" || item.kind !== "directory") {
      return { ...item };
    }

    return {
      ...item,
      childNodes: existing.childNodes,
      loadingChildren: existing.loadingChildren,
    };
  });
}

export function replaceDirectoryListing(
  items: RemoteFileNode[],
  directoryPath: string,
  listing: RemoteFileEntry[],
): RemoteFileNode[] {
  return updateFileNode(items, directoryPath, (item) => ({
    ...item,
    childNodes: mergeFileNodes(item.childNodes, listing),
    loadingChildren: false,
  }));
}

export function applyRootListing(
  items: RemoteFileNode[],
  listing: RemoteFileEntry[],
): RemoteFileNode[] {
  return mergeFileNodes(items, listing);
}

export function sortedExpandedDirectoryPaths(expandedKeys: string[]): string[] {
  return [...expandedKeys].sort((left, right) => remotePathDepth(left) - remotePathDepth(right));
}

export function retainExistingExpandedPaths(
  items: RemoteFileNode[],
  expandedKeys: string[],
): string[] {
  return expandedKeys.filter((key) => fileNodeExists(items, key));
}

export function terminalPathFor(file: RemoteFileEntry) {
  return file.kind === "directory" ? file.path : parentRemotePath(file.path);
}

export function currentDirectoryNode(path: string): RemoteFileNode {
  const normalized = path.replace(/\/+$/, "") || "/";
  const name = normalized === "/" ? "/" : normalized.slice(normalized.lastIndexOf("/") + 1);
  return {
    name,
    path: normalized,
    kind: "directory",
    size: 0,
    permissions: "-",
  };
}

export function clampFloatingPanelPosition(x: number, y: number) {
  return {
    x: Math.max(8, Math.min(x, window.innerWidth - 280)),
    y: Math.max(8, Math.min(y, window.innerHeight - 180)),
  };
}

export function filePropertiesPopoverLayout(pointerY: number, viewportHeight: number) {
  const anchorY = Math.max(0, Math.min(pointerY, viewportHeight - 1));
  const below = viewportHeight - anchorY - 1;
  // Choose a side before the asynchronous permissions form has its final height.
  const placement = anchorY > below ? "top" : "bottom";
  // Reserve space for the arrow and a margin at the window edge.
  const maxHeight = Math.max(0, Math.max(anchorY, below) - 24);
  return { anchorY, placement, maxHeight } as const;
}

export function updateFileNode(
  items: RemoteFileNode[],
  path: string,
  updater: (file: RemoteFileNode) => RemoteFileNode,
): RemoteFileNode[] {
  return items.map((item) => {
    if (remotePathsEqual(item.path, path)) {
      return updater(item);
    }

    if (item.childNodes) {
      return { ...item, childNodes: updateFileNode(item.childNodes, path, updater) };
    }

    return item;
  });
}

export function fileNodeExists(items: RemoteFileNode[], path: string): boolean {
  return items.some((item) => {
    if (remotePathsEqual(item.path, path)) {
      return true;
    }
    return item.childNodes ? fileNodeExists(item.childNodes, path) : false;
  });
}

export function removeFileNodes(items: RemoteFileNode[], paths: string[]): RemoteFileNode[] {
  const normalized = new Set(paths.map((path) => normalizeRemotePath(path)));
  return removeFileNodeSet(items, normalized);
}

function removeFileNodeSet(items: RemoteFileNode[], paths: Set<string>): RemoteFileNode[] {
  return items
    .filter((item) => !paths.has(normalizeRemotePath(item.path)))
    .map((item) =>
      item.childNodes
        ? { ...item, childNodes: removeFileNodeSet(item.childNodes, paths) }
        : item,
    );
}

export function flattenVisibleFiles(
  items: RemoteFileNode[],
  expandedKeys: string[],
  depth = 0,
): VisibleRemoteFileNode[] {
  return items.flatMap((item) => {
    const visibleItem = { ...item, depth };
    const expanded = expandedKeys.some((key) => remotePathsEqual(key, item.path));
    if (!expanded || !item.childNodes?.length) {
      return [visibleItem];
    }

    return [visibleItem, ...flattenVisibleFiles(item.childNodes, expandedKeys, depth + 1)];
  });
}

export async function hydrateExpandedFileNodes(
  items: RemoteFileNode[],
  expandedPaths: string[],
  loadChildren: (path: string) => Promise<RemoteFileEntry[] | undefined>,
): Promise<RemoteFileNode[]> {
  let nextItems = items;

  // Parents must be applied first so nested expanded directories exist in the
  // tree before their own listings are requested.
  for (const directoryPath of sortedExpandedDirectoryPaths(expandedPaths)) {
    if (!fileNodeExists(nextItems, directoryPath)) {
      continue;
    }
    const children = await loadChildren(directoryPath);
    if (!children) {
      continue;
    }
    nextItems = replaceDirectoryListing(nextItems, directoryPath, children);
  }

  return nextItems;
}
