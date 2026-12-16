import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";

export type MousePoint = { clientX: number; clientY: number; ctrlKey?: boolean };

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

  function start(
    event: ReactMouseEvent<HTMLElement>,
    source: S,
    locate: (point: MousePoint) => T | undefined,
    scrollContainer?: HTMLElement,
  ) {
    if (!enabled || event.button !== 0) return;
    cleanupRef.current?.();
    setDrag(undefined);
    const { clientX, clientY } = event;
    let dragging = false;
    let scrollFrame: number | undefined;
    let point: MousePoint = { clientX, clientY };

    function scrollAtEdge() {
      scrollFrame = undefined;
      if (!scrollContainer) return;
      const { left, right, top, bottom } = scrollContainer.getBoundingClientRect();
      if (point.clientX < left || point.clientX > right || point.clientY < top || point.clientY > bottom) return;
      const edge = Math.min(44, (bottom - top) / 4);
      const speed = Math.max(0, point.clientY - bottom + edge) - Math.max(0, top + edge - point.clientY);
      if (!speed) return;
      const before = scrollContainer.scrollTop;
      scrollContainer.scrollTop += Math.sign(speed) * Math.ceil(Math.abs(speed) / 4);
      if (before === scrollContainer.scrollTop) return;
      setDrag({ source, target: locate(point) });
      scrollFrame = requestAnimationFrame(scrollAtEdge);
    }

    function move(event: MouseEvent) {
      if (!dragging && Math.max(Math.abs(event.clientX - clientX), Math.abs(event.clientY - clientY)) <= 4)
        return;
      dragging = true;
      event.preventDefault();
      point = { clientX: event.clientX, clientY: event.clientY, ctrlKey: event.ctrlKey };
      setDrag({ source, target: locate(point) });
      if (scrollContainer && scrollFrame === undefined) scrollFrame = requestAnimationFrame(scrollAtEdge);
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

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") cancel();
    }

    function cleanup() {
      if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame);
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", finish);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", cancel);
      cleanupRef.current = undefined;
    }

    cleanupRef.current = cleanup;
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", finish);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", cancel);
  }

  return { drag, start };
}
