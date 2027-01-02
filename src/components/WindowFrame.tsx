import { tr } from "../i18n";
import { Minus, Maximize2, X } from "lucide-react";

type WindowFrameProps = {
  onMinimize: () => void;
  onToggleMaximize: () => void;
  onClose: () => void;
};

export function WindowFrame({
  onMinimize,
  onToggleMaximize,
  onClose,
}: WindowFrameProps) {
  return (
    <div className="window-frame">
      <div className="window-drag-strip" data-tauri-drag-region />
      <div className="window-controls">
        <button type="button" aria-label={tr("最小化窗口")} onClick={onMinimize}>
          <Minus size={14} />
        </button>
        <button
          type="button"
          aria-label={tr("最大化窗口")}
          onClick={onToggleMaximize}
        >
          <Maximize2 size={13} />
        </button>
        <button
          type="button"
          className="window-close-button"
          aria-label={tr("关闭窗口")}
          onClick={onClose}
        >
          <X size={15} />
        </button>
      </div>
    </div>
  );
}

