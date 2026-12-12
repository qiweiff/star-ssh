import { afterEach, expect, it, vi } from "vitest";
import { hookDriver } from "../test/hookDriver";
import { usePanelData } from "./usePanelData";

vi.mock("react", async () => {
  const { react } = (await import("../test/hookDriver")).hookDriver;
  return { ...react, useLayoutEffect: react.useEffect };
});
const workspace = vi.hoisted(() => ({ active: true }));
vi.mock("../utils/workspaceActivity", () => ({ useWorkspaceActive: () => workspace.active }));

afterEach(() => {
  hookDriver.reset();
  workspace.active = true;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

it("keeps first-load failure, successful empty data, and failed refresh distinct", async () => {
  const first = deferred<string[]>();
  const load = vi.fn<() => Promise<string[]>>()
    .mockReturnValueOnce(first.promise)
    .mockRejectedValueOnce(new Error("读取失败"))
    .mockResolvedValueOnce([])
    .mockRejectedValueOnce(new Error("刷新出错"));
  const render = () => hookDriver.render(() => usePanelData("ssh", load, { auto: false }));

  const pending = render().refresh();
  expect(render()).toMatchObject({ loaded: false, loading: true });
  first.resolve(["one"]);
  await pending;
  expect(render()).toMatchObject({ loaded: true, loading: false, data: ["one"] });

  hookDriver.reset();
  await render().refresh();
  expect(render()).toMatchObject({ loaded: false, loading: false, error: "读取失败" });
  await render().refresh();
  expect(render()).toMatchObject({ loaded: true, loading: false, data: [], error: undefined });
  await render().refresh();
  expect(render()).toMatchObject({ loaded: true, loading: false, data: [], error: "刷新出错" });
});

it("ignores older reads after refresh, scope changes, or unmount", async () => {
  const older = deferred<string>();
  const newer = deferred<string>();
  const abandoned = deferred<string>();
  const unmounted = deferred<string>();
  const load = vi.fn<() => Promise<string>>()
    .mockReturnValueOnce(older.promise)
    .mockReturnValueOnce(newer.promise)
    .mockReturnValueOnce(abandoned.promise)
    .mockReturnValueOnce(unmounted.promise);
  const render = (scope = "first") => hookDriver.render(() => usePanelData(scope, load, { auto: false }));

  const oldRead = render().refresh();
  const newRead = render().refresh();
  newer.resolve("new");
  await newRead;
  older.resolve("old");
  await oldRead;
  expect(render().data).toBe("new");

  const abandonedRead = render().refresh();
  expect(render("second").data).toBeUndefined();
  abandoned.resolve("from first connection");
  await abandonedRead;
  expect(render("second").data).toBeUndefined();

  const discarded = render("second").refresh();
  hookDriver.reset();
  unmounted.resolve("after unmount");
  await discarded;
  expect(render("second").data).toBeUndefined();
});

it("loads visible panels, skips overlapping polls, and keeps loaded data when hidden", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { setInterval, clearInterval });
  const next = deferred<string>();
  const load = vi.fn<() => Promise<string>>()
    .mockReturnValueOnce(next.promise)
    .mockResolvedValue("updated");
  const render = () => hookDriver.render(() => usePanelData("ssh", load, { pollMs: 100 }));

  workspace.active = false;
  render();
  await vi.advanceTimersByTimeAsync(200);
  expect(load).not.toHaveBeenCalled();

  workspace.active = true;
  render();
  await vi.advanceTimersByTimeAsync(200);
  expect(load).toHaveBeenCalledTimes(1);
  next.resolve("first");
  await next.promise;
  expect(render().data).toBe("first");

  workspace.active = false;
  render();
  await vi.advanceTimersByTimeAsync(200);
  expect(load).toHaveBeenCalledTimes(1);
  expect(render().data).toBe("first");

  workspace.active = true;
  render();
  await vi.advanceTimersByTimeAsync(100);
  expect(render().data).toBe("updated");
});
