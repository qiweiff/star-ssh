import { createPortal } from "react-dom";
import type { RemoteFileEntry } from "../types";
import { compactFileInfo } from "../utils/fileDisplay";

type FileInfoTooltipProps = {
  file: RemoteFileEntry;
  x: number;
  y: number;
};

export function FileInfoTooltip({ file, x, y }: FileInfoTooltipProps) {
  const left = Math.min(x + 14, window.innerWidth - 280);
  const top = Math.min(y + 14, window.innerHeight - 40);

  return createPortal(
    <div className="file-tooltip" style={{ left, top }}>
      {compactFileInfo(file).map((item, index) => (
        <span key={`${item}-${index}`}>{item}</span>
      ))}
    </div>,
    document.body,
  );
}
