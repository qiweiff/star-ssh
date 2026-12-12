import type { DragEvent as ReactDragEvent } from "react";
import { expect, it, vi } from "vitest";
import { terminalPathArguments } from "../workspace/terminalCommands";
import { finishRemoteFileDrag, registerTerminalFileDrop, startRemoteFileDrag } from "./remoteFileDrag";

function fixture(sameWorkspace = true) {
  const terminal = new EventTarget() as HTMLElement;
  const workspace = { contains: (node: Element) => sameWorkspace && node === terminal };
  const elementFromPoint = vi.fn().mockReturnValue({ parentElement: terminal });
  const source = { isConnected: true, closest: () => workspace, ownerDocument: { elementFromPoint } };
  const store = new Map<string, string>();
  const dataTransfer = {
    get types() { return [...store.keys()]; },
    setData: (type: string, value: string) => store.set(type, value),
    dropEffect: "none",
  };
  const event = { currentTarget: source, dataTransfer, clientX: 300, clientY: 150, buttons: 0 } as unknown as ReactDragEvent<HTMLElement>;
  const panel = { contains: (node: unknown) => node === source } as HTMLElement;
  const insert = vi.fn();
  const download = vi.fn();
  registerTerminalFileDrop(terminal, insert);
  return {
    insert, download, elementFromPoint, source,
    start: (path: string) => startRemoteFileDrag(event, path, [{ path: "/a" }, { path: "/b" }]),
    dispatch: (type: string) => terminal.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { dataTransfer })),
    finish: () => finishRemoteFileDrag(event, panel, download),
  };
}

it("drops the selection in visible order exactly once and consumes the quick download", () => {
  const drag = fixture();
  drag.start("/b");
  drag.dispatch("dragover");
  drag.dispatch("drop");
  drag.finish();
  expect(drag.insert.mock.calls).toEqual([[["/a", "/b"]]]);
  expect(drag.download).not.toHaveBeenCalled();
});

it("uses the WebView release point for an intercepted drop of an unselected entry", () => {
  const drag = fixture();
  drag.start("/c");
  drag.finish();
  expect(drag.elementFromPoint).toHaveBeenCalledWith(300, 150);
  expect(drag.insert.mock.calls).toEqual([[["/c"]]]);
  expect(drag.download).not.toHaveBeenCalled();
});

it("ignores external drags, cancelled HTML drops and terminals in another workspace", () => {
  const drag = fixture();
  drag.dispatch("drop");
  drag.start("/a");
  drag.dispatch("dragover");
  drag.finish();
  expect(drag.insert).not.toHaveBeenCalled();
  expect(drag.download).not.toHaveBeenCalled();
  const foreign = fixture(false);
  foreign.start("/a");
  foreign.dispatch("drop");
  foreign.finish();
  expect(foreign.insert).not.toHaveBeenCalled();
  expect(foreign.download).not.toHaveBeenCalled();
});

it("preserves quick download outside the WebView and ignores a release inside the file list", () => {
  const drag = fixture();
  drag.elementFromPoint.mockReturnValueOnce(drag.source).mockReturnValueOnce(null);
  drag.start("/c");
  drag.finish();
  expect(drag.download).not.toHaveBeenCalled();
  drag.start("/c");
  drag.finish();
  expect(drag.download).toHaveBeenCalledOnce();
});

it("quotes every path as one shell argument and rejects terminal control bytes in any argument", () => {
  expect(terminalPathArguments(["/mnt/cert2.pem", "/it's $1; *.txt"])).toBe("'/mnt/cert2.pem' '/it'\"'\"'s $1; *.txt'");
  for (const control of ["\n", "\r", "\t", "\x03", "\x1b", "\x7f"]) {
    expect(terminalPathArguments(["/a", "/b" + control + "c"])).toBeNull();
  }
});
