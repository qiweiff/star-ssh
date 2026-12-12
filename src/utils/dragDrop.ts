import { parentRemotePath } from "./remoteFiles";
import { dragPositionCandidates, normalizeDragPosition } from "./selection";

export type DropUploadTarget = {
  rowPath: string | null;
  targetDir: string;
};

export function dropUploadTargetFromEntry(
  file: { path: string; kind: string } | undefined,
  currentDir: string,
): DropUploadTarget {
  if (!file) {
    return { rowPath: null, targetDir: currentDir };
  }
  return {
    rowPath: file.path,
    targetDir: file.kind === "directory" ? file.path : parentRemotePath(file.path),
  };
}

export function visibleDropRowPath(
  target: DropUploadTarget | null | undefined,
  items: { path: string }[],
) {
  if (!target?.rowPath) {
    return null;
  }
  return items.some((item) => item.path === target.rowPath) ? target.rowPath : null;
}

export function elementFromDropPoint(x: number, y: number) {
  const point = normalizeDragPosition(x, y);
  return document.elementFromPoint(point.x, point.y);
}

export function isPointInsideElement(element: HTMLElement | null, x: number, y: number) {
  return element?.contains(elementFromDropPoint(x, y)) ?? false;
}

export function mouseDropTarget(
  root: HTMLElement | null,
  selector: string,
  { clientX, clientY }: { clientX: number; clientY: number },
) {
  const element = document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>(selector);
  if (!element || !root?.contains(element)) return;
  const { top, height } = element.getBoundingClientRect();
  return { element, above: clientY < top + height / 2 };
}

export function reorderIds(ids: string[], source: string, target: string, above: boolean) {
  const sourceIndex = ids.indexOf(source);
  const targetIndex = ids.indexOf(target);
  if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return;
  const insertIndex = targetIndex + Number(!above) - Number(sourceIndex < targetIndex);
  if (insertIndex === sourceIndex) return;
  const next = [...ids];
  next.splice(sourceIndex, 1);
  next.splice(insertIndex, 0, source);
  return next;
}

export function pathFromDragPoint(
  root: HTMLElement | null,
  selector: string,
  datasetKey: string,
  x: number,
  y: number,
) {
  for (const point of dragPositionCandidates(x, y)) {
    const element = document.elementFromPoint(point.x, point.y);
    const path = element?.closest<HTMLElement>(selector)?.dataset[datasetKey];
    if (path) {
      return path;
    }
  }

  for (const point of dragPositionCandidates(x, y)) {
    const rows = Array.from(root?.querySelectorAll<HTMLElement>(selector) ?? []);
    const row = rows.find((item) => {
      const rect = item.getBoundingClientRect();
      return point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom;
    });
    const path = row?.dataset[datasetKey];
    if (path) {
      return path;
    }
  }

  return null;
}
