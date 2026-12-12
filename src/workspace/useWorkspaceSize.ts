import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import {
  clampWorkspaceFilePanelWidth,
  WORKSPACE_RESIZER_WIDTH,
  workspaceFullscreenAtPosition,
  type DockSide,
} from "../utils/workspaceTabs";

const expandedWidth = 960;

export function useWorkspaceSize(
  filePanelWidth: number,
  setFilePanelWidth: (width: number) => void,
  fullscreen: DockSide | undefined,
  setFullscreen: (side: DockSide | undefined) => void,
) {
  const element = useRef<HTMLDivElement>(null);
  const collapsedWidth = useRef({ left: filePanelWidth, right: filePanelWidth });
  const cleanupRef = useRef<(() => void) | undefined>(undefined);
  const [workspaceWidth, setWorkspaceWidth] = useState<number>();
  const [resizing, setResizing] = useState(false);
  const [preview, setPreview] = useState<{ fullscreen: DockSide | undefined }>();

  useEffect(() => {
    if (!element.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setWorkspaceWidth(Math.floor(entry.contentRect.width)));
    observer.observe(element.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => () => cleanupRef.current?.(), []);
  useLayoutEffect(() => {
    // Keep the last drag width as the base for a collapse already in motion.
    if (!resizing && !fullscreen) element.current?.style.removeProperty("--workspace-drag-width");
  }, [fullscreen, resizing]);

  function expand(expanded: boolean, side: DockSide, leftMin: number, rightMin: number) {
    if (!expanded) {
      setFilePanelWidth(collapsedWidth.current[side]);
      return;
    }
    const workspace = element.current;
    if (!workspace) return;
    const panel = workspace.children.item(side === "left" ? 0 : 2);
    const splitWidth = clampWorkspaceFilePanelWidth(filePanelWidth, workspace.clientWidth, side, leftMin, rightMin);
    const currentWidth = fullscreen ? splitWidth : panel?.getBoundingClientRect().width ?? splitWidth;
    collapsedWidth.current[side] = currentWidth;
    const width = clampWorkspaceFilePanelWidth(
      expandedWidth,
      workspace.getBoundingClientRect().width,
      side,
      leftMin,
      rightMin,
    );
    setFilePanelWidth(Math.max(currentWidth, width));
  }

  function startResize(
    event: ReactPointerEvent<HTMLDivElement>,
    side: DockSide,
    leftMin: number,
    rightMin: number,
  ) {
    const workspace = element.current;
    if (!workspace || event.button !== 0 || cleanupRef.current) return;
    event.preventDefault();
    const handle = event.currentTarget;
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const left = workspace.getBoundingClientRect().left + workspace.clientLeft;
    const workspaceSize = workspace.clientWidth;
    const grabOffset = startX - handle.getBoundingClientRect().left;
    const clamp = (width: number) =>
      clampWorkspaceFilePanelWidth(width, workspaceSize, side, leftMin, rightMin);
    let previewFullscreen = fullscreen;
    let frame = 0;
    let moved = false;
    handle.focus({ preventScroll: true });
    handle.setPointerCapture(pointerId);
    setResizing(true);

    function geometry(clientX: number) {
      const position = clientX - left;
      const dividerLeft = position - grabOffset;
      return {
        fullscreen: workspaceFullscreenAtPosition(position, workspaceSize),
        width: clamp(side === "left" ? dividerLeft : workspaceSize - dividerLeft - WORKSPACE_RESIZER_WIDTH),
      };
    }
    const paintWidth = (width: number) => workspace.style.setProperty("--workspace-drag-width", `${width}px`);
    function move(pointer: PointerEvent) {
      if (pointer.pointerId !== pointerId || (!moved && pointer.clientX === startX)) return;
      moved = true;
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        const next = geometry(pointer.clientX);
        if (!next.fullscreen) paintWidth(next.width);
        if (next.fullscreen !== previewFullscreen) {
          previewFullscreen = next.fullscreen;
          setPreview({ fullscreen: next.fullscreen });
        }
      });
    }
    function finish(pointer: PointerEvent) {
      if (pointer.pointerId !== pointerId) return;
      const next = moved || pointer.clientX !== startX ? geometry(pointer.clientX) : undefined;
      stop(next);
    }
    function cancel(event: Event) {
      if ("pointerId" in event && event.pointerId !== pointerId) return;
      stop();
    }
    function stop(next?: ReturnType<typeof geometry>) {
      cleanup();
      if (next) {
        if (!next.fullscreen) {
          paintWidth(next.width);
          setFilePanelWidth(next.width);
        }
        if (next.fullscreen !== fullscreen) setFullscreen(next.fullscreen);
      }
      setPreview(undefined);
      setResizing(false);
    }
    function cleanup() {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", cancel);
      handle.removeEventListener("lostpointercapture", cancel);
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      cleanupRef.current = undefined;
    }
    cleanupRef.current = cleanup;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", cancel);
    handle.addEventListener("lostpointercapture", cancel);
  }

  function resizeWithKeyboard(event: KeyboardEvent<HTMLDivElement>, side: DockSide, leftMin: number, rightMin: number) {
    if (resizing) return;
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      setFullscreen(event.key === "Home" ? "right" : "left");
      return;
    }
    if (event.key === "Enter" && fullscreen) {
      event.preventDefault();
      setFullscreen(undefined);
      return;
    }
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    if (fullscreen) {
      if ((fullscreen === "right") === (event.key === "ArrowRight")) setFullscreen(undefined);
      return;
    }
    const step = (event.key === "ArrowRight") === (side === "left") ? 32 : -32;
    const available = element.current?.clientWidth;
    const width = clampWorkspaceFilePanelWidth(filePanelWidth, available, side, leftMin, rightMin);
    setFilePanelWidth(clampWorkspaceFilePanelWidth(width + step, available, side, leftMin, rightMin));
  }

  return { element, workspaceWidth, resizing, fullscreen: preview ? preview.fullscreen : fullscreen, expand, startResize, resizeWithKeyboard };
}
