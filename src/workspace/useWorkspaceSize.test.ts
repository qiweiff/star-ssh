import { afterEach, expect, it, vi } from "vitest";
import { hookDriver } from "../test/hookDriver";
import type { DockSide } from "../utils/workspaceTabs";
import { useWorkspaceSize } from "./useWorkspaceSize";

vi.mock("react", async () => {
  const { react } = (await import("../test/hookDriver")).hookDriver;
  return { ...react, useLayoutEffect: react.useEffect };
});

afterEach(() => {
  hookDriver.reset();
  vi.unstubAllGlobals();
});

function resizeFixture(initial?: DockSide) {
  let fullscreen = initial;
  let width = 320;
  let frame: FrameRequestCallback | undefined;
  const window = Object.assign(new EventTarget(), {
    requestAnimationFrame: (callback: FrameRequestCallback) => { frame = callback; return 1; },
    cancelAnimationFrame: () => { frame = undefined; },
  });
  vi.stubGlobal("window", window);

  const style = new Map<string, string>();
  const workspace = {
    clientLeft: 1,
    clientWidth: 1000,
    getBoundingClientRect: () => ({ left: 9 }),
    style: { setProperty: style.set.bind(style), removeProperty: style.delete.bind(style) },
  };
  const setWidth = vi.fn((next: number) => { width = next; });
  const setFullscreen = vi.fn((next: DockSide | undefined) => { fullscreen = next; });
  const render = () => hookDriver.render(() => {
    const size = useWorkspaceSize(width, setWidth, fullscreen, setFullscreen);
    size.element.current = workspace as unknown as HTMLDivElement;
    return size;
  });
  const press = (x: number, fileSide: DockSide = "left") => {
    const handle = Object.assign(new EventTarget(), {
      getBoundingClientRect: () => ({ left: x - 4 }),
      focus: vi.fn(),
      setPointerCapture: vi.fn(),
      hasPointerCapture: () => true,
      releasePointerCapture: vi.fn(),
    });
    render().startResize({
      clientX: x, pointerId: 1, button: 0, currentTarget: handle, preventDefault: vi.fn(),
    } as never, fileSide, 300, 420);
    return handle;
  };
  const pointer = (type: string, clientX: number) =>
    window.dispatchEvent(Object.assign(new Event(type), { pointerId: 1, clientX }));
  const move = (x: number) => {
    pointer("pointermove", x);
    frame?.(0);
    return render().fullscreen;
  };
  return { render, press, pointer, move, style, setFullscreen, setWidth };
}

it.each([
  { edge: 14, visible: "right", file: "left", divider: 334, inner: 400, width: 386 },
  { edge: 1006, visible: "left", file: "right", divider: 686, inner: 545, width: 461 },
] as const)("snaps to fullscreen $visible and restores the hidden side from the edge", (test) => {
  const { render, press, move, pointer, setFullscreen, setWidth, style } = resizeFixture();
  press(test.divider, test.file);
  expect(move(test.edge)).toBe(test.visible);
  expect(setFullscreen).not.toHaveBeenCalled();
  pointer("pointerup", test.edge);
  expect(render().fullscreen).toBe(test.visible);
  expect(setFullscreen).toHaveBeenCalledExactlyOnceWith(test.visible);
  expect(setWidth).not.toHaveBeenCalled();

  press(test.edge, test.file);
  pointer("pointerup", test.edge);
  expect(render().fullscreen).toBe(test.visible);
  press(test.edge, test.file);
  expect(move(test.inner)).toBeUndefined();
  pointer("pointerup", test.inner);
  expect(render().fullscreen).toBeUndefined();
  expect(setWidth).toHaveBeenCalledExactlyOnceWith(test.width);
  expect(style.has("--workspace-drag-width")).toBe(false);
});

it("can reverse an edge snap in the same gesture and uses the release position", () => {
  const { render, press, move, pointer, setFullscreen, setWidth } = resizeFixture();
  press(334);
  expect(move(14)).toBe("right");
  expect(move(405)).toBeUndefined();
  pointer("pointerup", 454);
  expect(render().fullscreen).toBeUndefined();
  expect(setFullscreen).not.toHaveBeenCalled();
  expect(setWidth).toHaveBeenCalledExactlyOnceWith(440);
});

it("cancels the preview and releases pointer capture without saving", () => {
  const { render, press, move, pointer, setFullscreen, setWidth, style } = resizeFixture("right");
  const handle = press(14);
  expect(move(485)).toBeUndefined();
  expect(style.get("--workspace-drag-width")).toBe("471px");
  pointer("pointercancel", 485);
  expect(render().fullscreen).toBe("right");
  expect(render().resizing).toBe(false);
  expect(style.get("--workspace-drag-width")).toBe("471px");
  expect(handle.releasePointerCapture).toHaveBeenCalledExactlyOnceWith(1);
  expect(setFullscreen).not.toHaveBeenCalled();
  expect(setWidth).not.toHaveBeenCalled();
});
