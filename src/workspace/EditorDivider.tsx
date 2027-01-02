import { tr } from "../i18n";
import { useRef, useState } from "react";

const initialHeight = 60;
const minimum = 20;
const maximum = 80;

export function EditorDivider({ visible }: { visible: boolean }) {
  const handle = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(initialHeight);
  const drag = useRef<{ pointer: number; offset: number; start: number }>(undefined);

  function resize(value: number) {
    const next = Math.round(Math.max(minimum, Math.min(maximum, value)));
    handle.current?.parentElement?.style.setProperty("--workspace-editor-height", next + "%");
    setHeight(next);
  }

  return (
    <div ref={handle} className="workspace-editor-divider" hidden={!visible}
      role="separator" tabIndex={0} aria-label={tr("调整编辑器和下方面板高度")} aria-orientation="horizontal"
      aria-valuemin={minimum} aria-valuemax={maximum} aria-valuenow={height}
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current) return;
        const target = event.currentTarget;
        event.preventDefault();
        target.focus({ preventScroll: true });
        target.setPointerCapture(event.pointerId);
        drag.current = { pointer: event.pointerId, offset: event.clientY - target.getBoundingClientRect().top, start: height };
      }}
      onPointerMove={(event) => {
        const target = event.currentTarget;
        if (drag.current?.pointer !== event.pointerId || !target.parentElement) return;
        const bounds = target.parentElement.getBoundingClientRect();
        if (bounds.height) resize((event.clientY - bounds.top - drag.current.offset) / bounds.height * 100);
      }}
      onPointerCancel={() => { if (drag.current) resize(drag.current.start); }}
      onLostPointerCapture={() => { drag.current = undefined; }}
      onDoubleClick={() => resize(initialHeight)}
      onKeyDown={(event) => {
        switch (event.key) {
          case "ArrowUp": resize(height - 5); break;
          case "ArrowDown": resize(height + 5); break;
          case "Home": resize(minimum); break;
          case "End": resize(maximum); break;
          case "Enter": resize(initialHeight); break;
          default: return;
        }
        event.preventDefault();
      }}
    />
  );
}
