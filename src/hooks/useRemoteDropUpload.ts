import { useEffect, useRef, useState, type RefObject } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isPointInsideElement, type DropUploadTarget } from "../utils/dragDrop";

type UseRemoteDropUploadOptions = {
  enabled: boolean;
  containerRef: RefObject<HTMLElement | null>;
  resolveTarget: (x: number, y: number) => DropUploadTarget;
  onDropPaths: (paths: string[], targetDir: string) => void;
  clearDelay?: number;
};

export function useRemoteDropUpload({
  enabled,
  containerRef,
  resolveTarget,
  onDropPaths,
  clearDelay = 900,
}: UseRemoteDropUploadOptions) {
  const resolveTargetRef = useRef(resolveTarget);
  const onDropPathsRef = useRef(onDropPaths);
  const targetDirRef = useRef<string | null>(null);
  const clearTimerRef = useRef<number | null>(null);
  const [dropTarget, setDropTarget] = useState<DropUploadTarget | null>(null);

  resolveTargetRef.current = resolveTarget;
  onDropPathsRef.current = onDropPaths;

  useEffect(() => {
    if (!enabled) {
      return;
    }

    let disposed = false;
    let unlisten: (() => void) | undefined;

    function clearTimer() {
      if (clearTimerRef.current !== null) {
        window.clearTimeout(clearTimerRef.current);
        clearTimerRef.current = null;
      }
    }

    function clearDropTarget() {
      clearTimer();
      targetDirRef.current = null;
      setDropTarget(null);
    }

    function updateDropTarget(x: number, y: number) {
      const target = resolveTargetRef.current(x, y);
      targetDirRef.current = target.targetDir;
      setDropTarget(target);
      clearTimer();
      clearTimerRef.current = window.setTimeout(clearDropTarget, clearDelay);
    }

    void getCurrentWindow().onDragDropEvent((event) => {
      if (disposed) {
        return;
      }

      const payload = event.payload;
      if (payload.type === "leave") {
        clearDropTarget();
        return;
      }

      if (payload.type === "enter" || payload.type === "over") {
        if (isPointInsideElement(containerRef.current, payload.position.x, payload.position.y)) {
          updateDropTarget(payload.position.x, payload.position.y);
        } else {
          clearDropTarget();
        }
        return;
      }

      if (payload.type === "drop") {
        const inside = isPointInsideElement(containerRef.current, payload.position.x, payload.position.y);
        const targetDir =
          targetDirRef.current ?? resolveTargetRef.current(payload.position.x, payload.position.y).targetDir;
        clearDropTarget();
        if (inside && payload.paths.length > 0) {
          onDropPathsRef.current(payload.paths, targetDir);
        }
      }
    }).then((unsubscribe) => {
      if (disposed) {
        unsubscribe();
        return;
      }
      unlisten = unsubscribe;
    });

    window.addEventListener("blur", clearDropTarget);
    window.addEventListener("dragend", clearDropTarget);
    window.addEventListener("drop", clearDropTarget);
    document.addEventListener("visibilitychange", clearDropTarget);

    return () => {
      disposed = true;
      clearDropTarget();
      window.removeEventListener("blur", clearDropTarget);
      window.removeEventListener("dragend", clearDropTarget);
      window.removeEventListener("drop", clearDropTarget);
      document.removeEventListener("visibilitychange", clearDropTarget);
      unlisten?.();
    };
  }, [clearDelay, containerRef, enabled]);

  return dropTarget;
}
