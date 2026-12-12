import { afterEach, expect, it, vi } from "vitest";
import { hookDriver } from "../test/hookDriver";
import { useTabDrag } from "./tabDrag";

vi.mock("react", async () => (await import("../test/hookDriver")).hookDriver.react);

afterEach(() => {
  hookDriver.reset();
  vi.unstubAllGlobals();
});

it("keeps clicks in place, commits a drag once and cancels when the window loses focus", () => {
  const window = new EventTarget();
  vi.stubGlobal("window", window);
  const drop = vi.fn();
  const render = () => hookDriver.render(() => useTabDrag<string, string>(drop));
  const press = () =>
    render().start({ button: 0, clientX: 20, clientY: 10 } as never, "files", () => "terminal");
  const event = (type: string, x: number) =>
    window.dispatchEvent(Object.assign(new Event(type), { button: 0, clientX: x, clientY: 10 }));
  press();
  event("mousemove", 23);
  event("mouseup", 23);
  expect(drop).not.toHaveBeenCalled();
  press();
  event("mousemove", 32);
  expect(render().drag?.target).toBe("terminal");
  event("blur", 32);
  event("mouseup", 32);
  expect(drop).not.toHaveBeenCalled();
  press();
  event("mousemove", 32);
  event("mouseup", 32);
  event("mouseup", 32);
  expect(drop).toHaveBeenCalledExactlyOnceWith("files", "terminal");
});

it("resolves the drop from mouseup even before the drag indicator rerenders", () => {
  const window = new EventTarget();
  vi.stubGlobal("window", window);
  const drop = vi.fn();
  const { start } = hookDriver.render(() => useTabDrag<string, string>(drop));
  start(
    { button: 0, clientX: 10, clientY: 10 } as never,
    "source",
    ({ clientX }) => clientX >= 30 ? "last" : "first",
  );
  window.dispatchEvent(Object.assign(new Event("mousemove"), { clientX: 20, clientY: 10 }));
  window.dispatchEvent(Object.assign(new Event("mouseup"), { button: 0, clientX: 35, clientY: 10 }));
  expect(drop).toHaveBeenCalledExactlyOnceWith("source", "last");
});
