import { afterEach, expect, it, vi } from "vitest";
import { hookDriver } from "../test/hookDriver";
import { selectLanguage, tr } from "../i18n";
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
  selectLanguage("system");
});

it("redisplays the last error in the selected language without repeating the request", async () => {
  const load = vi.fn().mockRejectedValue(new Error("用户名已存在"));
  const render = () => hookDriver.render(() => usePanelData("ssh", load, { auto: false }));
  selectLanguage("en");
  await render().refresh();
  expect(render().error).toBe("Username already exists");
  for (const language of ["ja", "ru", "zh-CN"] as const) {
    selectLanguage(language);
    expect(render().error).toBe(tr("用户名已存在"));
  }
  expect(load).toHaveBeenCalledTimes(1);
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

it("stops only the displayed read, pauses polling until retry and discards late data", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { setInterval, clearInterval });
  const abandoned = deferred<string>();
  const next = deferred<string>();
  const load = vi.fn<() => Promise<string>>()
    .mockReturnValueOnce(abandoned.promise)
    .mockReturnValueOnce(next.promise)
    .mockResolvedValue("poll");
  const render = () => hookDriver.render(() => usePanelData("server", load, { pollMs: 100 }));

  render();
  const stop = render().stopWaiting!;
  stop();
  expect(render()).toMatchObject({ stopped: true, loaded: false, loading: false, error: "已停止等待" });
  await vi.advanceTimersByTimeAsync(300);
  expect(load).toHaveBeenCalledTimes(1);

  const retry = render().refresh();
  stop();
  expect(render().loading).toBe(true);
  next.resolve("retry");
  await retry;
  abandoned.resolve("old");
  await abandoned.promise;
  expect(render().data).toBe("retry");
  expect(render().stopWaiting).toBeUndefined();
  await vi.advanceTimersByTimeAsync(100);
  expect(render().data).toBe("poll");
});

it("releases post-write controls when the stopped refresh never settles", async () => {
  const hung = deferred<string>();
  const render = () => hookDriver.render(() => usePanelData("server", () => hung.promise, { auto: false }));
  render().setData("saved");
  let busy = true;
  const done = render().refresh().finally(() => { busy = false; });
  render().stopWaiting!();
  await done;
  expect(busy).toBe(false);
  await render().refresh(async () => "recovered");
  expect(render().data).toBe("recovered");
});

it("keeps existing data on stop and never lets a stale stop undo a write", async () => {
  const stale = deferred<string>();
  const render = () => hookDriver.render(() => usePanelData("server", () => stale.promise, { auto: false }));
  render().setData("saved");
  const read = render().refresh();
  render().stopWaiting!();
  expect(render()).toMatchObject({ data: "saved", loaded: true, stopped: true, loading: false });
  const retry = render().refresh();
  const stop = render().stopWaiting!;
  render().setData("newer");
  stop();
  stale.resolve("stale");
  await Promise.all([read, retry]);
  expect(render().data).toBe("newer");
  expect(render().stopped).toBeFalsy();
});
