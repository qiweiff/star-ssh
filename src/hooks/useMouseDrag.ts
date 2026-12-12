import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";

export type MousePoint = { clientX: number; clientY: number };

// A press remains a click until the pointer crosses the drag threshold.
export function useMouseDrag<S, T>(onDrop: (source: S, target: T) => void, enabled = true) {
  const onDropRef = useRef(onDrop);
  onDropRef.current = onDrop;
  const cleanupRef = useRef<(() => void) | undefined>(undefined);
  const [drag, setDrag] = useState<{ source: S; target?: T }>();

  useEffect(() => () => cleanupRef.current?.(), []);
  useEffect(() => {
    if (!enabled) {
      cleanupRef.current?.();
      setDrag(undefined);
    }
  }, [enabled]);

  function start(event: ReactMouseEvent<HTMLElement>, source: S, locate: (point: MousePoint) => T | undefined) {
    if (!enabled || event.button !== 0) return;
    cleanupRef.current?.();
    setDrag(undefined);
    const { clientX, clientY } = event;
    let dragging = false;

    function move(event: MouseEvent) {
      if (!dragging && Math.max(Math.abs(event.clientX - clientX), Math.abs(event.clientY - clientY)) <= 4)
        return;
      dragging = true;
      event.preventDefault();
      setDrag({ source, target: locate(event) });
    }

    function finish(event: MouseEvent) {
      if (event.button !== 0) return;
      cancel();
      if (!dragging) return;
      const target = locate(event);
      if (target !== undefined) onDropRef.current(source, target);
    }

    function cancel() {
      cleanup();
      setDrag(undefined);
    }

    function cleanup() {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", finish);
      window.removeEventListener("blur", cancel);
      cleanupRef.current = undefined;
    }

    cleanupRef.current = cleanup;
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", finish);
    window.addEventListener("blur", cancel);
  }

  return { drag, start };
}
