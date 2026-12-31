import type { IBufferLine } from "@xterm/xterm";
import { expect, it, vi } from "vitest";
import { terminalFileLinks } from "./terminalLinks";

function line(value: string) {
  const cells = Array.from(value).flatMap((text) => {
    const width = text === "错" ? 2 : 1;
    const cell = { getChars: () => text, getWidth: () => width };
    return width === 1 ? [cell] : [cell, undefined];
  });
  return {
    translateToString: () => value,
    getCell: (index: number) => cells[index],
    length: cells.length,
  } as IBufferLine;
}

it("converts diagnostics to terminal cells and opens only on an explicit modified click", () => {
  const open = vi.fn();
  const links = terminalFileLinks(line("错 /etc/nginx.conf:12:6: (/srv/www.sh:7)"), 4, open);
  expect(links.map((link) => link.text)).toEqual(["/etc/nginx.conf:12:6", "/srv/www.sh:7"]);
  expect(links[0].range).toEqual({ start: { x: 4, y: 4 }, end: { x: 23, y: 4 } });
  const click = (index: number, modifiers: Partial<MouseEvent>) =>
    links[index].activate({ button: 0, ...modifiers } as MouseEvent, links[index].text);
  click(0, {});
  click(0, { button: 2, ctrlKey: true });
  expect(open).not.toHaveBeenCalled();
  click(0, { ctrlKey: true });
  click(1, { metaKey: true });
  expect(open.mock.calls).toEqual([
    [{ path: "/etc/nginx.conf", lineNumber: 12, column: 6 }],
    [{ path: "/srv/www.sh", lineNumber: 7, column: 1 }],
  ]);
});

it("does not treat URLs, relative paths or bare ports as file references", () => {
  expect(terminalFileLinks(line("http://site:8080/path:4 ./file:12 /foo/../bar:7 10.0.0.5:22 /etc/hosts:0"), 1, vi.fn())).toEqual([]);
});
