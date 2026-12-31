import type { IBufferLine, ILink } from "@xterm/xterm";
import type { RemoteFilePosition } from "../types";

// Match absolute path:line[:column] in diagnostics. The terminal contents are
// untrusted: never run them, resolve URLs or read files while merely hovering.
const location = /(?:^|[\s("'[])(\/[\p{L}\p{N}._@+-]+(?:\/[\p{L}\p{N}._@+-]+)*):([1-9]\d{0,8})(?::([1-9]\d{0,8}))?(?=$|[\s:)"'\],])/gu;

export function terminalFileLinks(line: IBufferLine, y: number, open: (target: RemoteFilePosition) => void) {
  const text = line.translateToString(true);
  if (!text.includes(":") || !text.includes("/")) return [];
  const links: ILink[] = [];
  // Buffer coordinates count cells. A wide CJK glyph occupies two even when
  // it has only one UTF-16 code unit, and combining characters share a cell.
  let x = 0;
  let offset = 0;
  function cellBefore(index: number) {
    while (x < line.length && offset < index) {
      const cell = line.getCell(x);
      offset += cell?.getChars().length || 1;
      x += cell?.getWidth() || 1;
    }
    return x;
  }
  for (const match of text.matchAll(location)) {
    const [full, path, row, column] = match;
    if (path.split("/").some((component) => component === ".." || component === ".")) continue;
    const start = full.indexOf("/");
    const index = match.index ?? 0;
    links.push({
      text: full.slice(start),
      range: {
        start: { x: cellBefore(index + start) + 1, y },
        end: { x: cellBefore(index + full.length), y },
      },
      activate(event) {
        if (event.button === 0 && (event.ctrlKey || event.metaKey)) {
          open({ path, lineNumber: Number(row), column: Number(column ?? 1) });
        }
      },
    });
  }
  return links;
}
