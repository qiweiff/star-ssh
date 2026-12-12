import type { DragEvent as ReactDragEvent } from "react";

const dragType = "application/x-star-ssh-remote-files";
const workspaceSelector = "[data-ssh-workspace-tab-id]";
type InsertPaths = (paths: string[]) => void;

// The WebView has one native drag at a time. Keep the paths in-process so a
// text drag from another application cannot become terminal input.
let drag: {
  source: HTMLElement;
  workspace: Element | null;
  paths: string[];
  sawTerminalDragOver: boolean;
  dropped: boolean;
} | undefined;
const terminals = new WeakMap<Element, InsertPaths | null>();

export function startRemoteFileDrag(
  event: ReactDragEvent<HTMLElement>,
  path: string,
  selection: ReadonlyArray<{ path: string }>,
) {
  const source = event.currentTarget;
  drag = {
    source,
    workspace: source.closest(workspaceSelector),
    paths: selection.some((file) => file.path === path) ? selection.map((file) => file.path) : [path],
    sawTerminalDragOver: false,
    dropped: false,
  };
  event.dataTransfer.effectAllowed = "copy";
  event.dataTransfer.setData("text/plain", path);
  event.dataTransfer.setData(dragType, "1");
}

function canDropOn(element: Element) {
  return drag?.source.isConnected && drag.workspace?.contains(element);
}

export function registerTerminalFileDrop(element: HTMLElement, insert: InsertPaths | null) {
  terminals.set(element, insert);

  function over(event: DragEvent) {
    if (!drag || !event.dataTransfer?.types.includes(dragType)) return;
    event.preventDefault();
    drag.sawTerminalDragOver = true;
    event.dataTransfer.dropEffect = insert && canDropOn(element) ? "copy" : "none";
  }

  function drop(event: DragEvent) {
    if (!drag || !event.dataTransfer?.types.includes(dragType)) return;
    event.preventDefault();
    event.stopPropagation();
    if (drag.dropped) return;
    drag.dropped = true;
    if (canDropOn(element)) insert?.(drag.paths);
  }

  element.addEventListener("dragover", over);
  element.addEventListener("drop", drop);
  return () => {
    element.removeEventListener("dragover", over);
    element.removeEventListener("drop", drop);
    terminals.delete(element);
  };
}

export function finishRemoteFileDrag(
  event: ReactDragEvent<HTMLElement>,
  filePanel: HTMLElement | null,
  quickDownload: () => void,
) {
  if (!drag || drag.source !== event.currentTarget) return;
  const current = drag;
  drag = undefined;
  if (current.dropped || event.buttons !== 0) return;
  if (event.dataTransfer.dropEffect === "none" && event.clientX === 0 && event.clientY === 0) return;

  // Tauri's native file-drop handler on Windows can intercept HTML drop events.
  // DragEnd still reports the release point in CSS pixels, even on HiDPI.
  const hit = current.source.ownerDocument.elementFromPoint(event.clientX, event.clientY);
  for (let node = hit; node; node = node.parentElement) {
    if (!terminals.has(node)) continue;
    // If HTML dragover fired, only an actual drop may insert text: Escape cancels it.
    if (!current.sawTerminalDragOver && current.source.isConnected && current.workspace?.contains(node))
      terminals.get(node)?.(current.paths);
    return;
  }
  if (filePanel && !filePanel.contains(hit)) quickDownload();
}
