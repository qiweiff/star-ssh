import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hookDriver } from "../test/hookDriver";
import { getLocale, selectLanguage } from "../i18n";
import { getWorkbenchTheme } from "../theme/appearance";
import { defaultMenu, menuFor, saveMenu } from "../workspace/menuPreferences";
import { useAppPreferences, type AppPreferences } from "./useAppPreferences";

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn(), message: { error: vi.fn() } }));
vi.mock("react", async source => ({
  ...await source<typeof import("react")>(), ...(await import("../test/hookDriver")).hookDriver.react,
}));
vi.mock("antd", () => ({ App: { useApp: () => ({ message: ipc.message }) } }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: ipc.listen }));

const render = () => hookDriver.render(useAppPreferences);
const initial: AppPreferences = {
  restoreWorkspaceOnStartup: true, notifyAiAuthentication: true, autoConfirmSyncedHostKeys: true,
  autoConfirmNewAiHostKeys: false, reduceAiConfirmations: false, autoDownloadUpdates: true, notifyAppUpdates: true,
};
const stop = vi.fn();
let changed: () => Promise<void>;

beforeEach(() => {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", { documentElement: { dataset: {}, style: { setProperty: vi.fn() } } });
  ipc.listen.mockImplementation(async (_topic, listener) => {
    changed = listener;
    return stop;
  });
  ipc.invoke.mockResolvedValue(initial);
});

afterEach(async () => {
  hookDriver.reset();
  await Promise.resolve();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("applies shared display preferences without echoing stale storage events or replacing per-server menus", async () => {
  const db = new Map<string, string>();
  const setItem = vi.fn(db.set.bind(db));
  const removeItem = vi.fn(db.delete.bind(db));
  vi.stubGlobal("localStorage", { getItem: (name: string) => db.get(name) ?? null, setItem, removeItem });
  const send = (key: string | null) => window.dispatchEvent(Object.assign(new Event("storage"), { key }));
  const theme = "star-ssh:v1:color-theme", lang = "star-ssh:v1:language", menu = "star-ssh:v1:workspace-menu";
  saveMenu(["workspace", "clusters"], "connection:custom");
  const custom = menuFor("connection:custom");
  setItem.mockClear();
  render();
  db.set(theme, '"paper"');
  db.set(lang, '"ja"');
  db.set(menu, '["system","workspace","app:frp"]');
  send(theme);
  send(lang);
  send(menu);
  expect(getLocale()).toBe("ja");
  expect(getWorkbenchTheme().id).toBe("paper");
  expect(document.documentElement.dataset.theme).toBe("paper");
  expect(menuFor("connection:inherited")).toEqual(["workspace", "system", "app:frp"]);
  expect(menuFor("connection:custom")).toBe(custom);
  const pinned = menuFor();
  send(menu);
  expect(menuFor()).toBe(pinned);
  db.delete(menu);
  db.set(lang, '"ru"');
  window.dispatchEvent(new Event("focus"));
  expect(getLocale()).toBe("ru");
  expect(menuFor()).toBe(defaultMenu);
  expect(menuFor("connection:custom")).toBe(custom);
  expect(setItem).not.toHaveBeenCalled();
  expect(removeItem).not.toHaveBeenCalled();
  selectLanguage("en");
  setItem.mockImplementationOnce(() => { throw new Error("quota"); });
  expect(selectLanguage("ja")).toBe(false);
  window.dispatchEvent(new Event("focus"));
  expect(getLocale()).toBe("ja");
  db.clear();
  send(null);
  expect(getLocale()).toBe("zh-CN");
  expect(getWorkbenchTheme().id).toBe("graphite");
  hookDriver.reset();
  db.set(lang, '"en"');
  send(lang);
  window.dispatchEvent(new Event("focus"));
  expect(getLocale()).toBe("zh-CN");
});

it("only saves the MCP prompt preference and keeps the last value if saving fails", async () => {
  render();
  await vi.waitFor(() => expect(render()?.values.reduceAiConfirmations).toBe(false));
  const enabled = { ...initial, reduceAiConfirmations: true };
  ipc.invoke.mockResolvedValueOnce(enabled);
  await render()!.onChange("reduceAiConfirmations", true);
  expect(ipc.invoke).toHaveBeenLastCalledWith("save_app_preferences", { change: { reduceAiConfirmations: true } });
  expect(render()?.values).toEqual(enabled);
  ipc.invoke.mockRejectedValueOnce("save failed");
  await render()!.onChange("reduceAiConfirmations", false);
  expect(render()?.values).toEqual(enabled);
  expect(ipc.message.error).toHaveBeenCalledOnce();
});

it("discards stale reads and reloads once for concurrent saves while a local patch is in flight", async () => {
  render();
  await vi.waitFor(() => expect(render()?.values).toEqual(initial));
  expect(ipc.listen).toHaveBeenCalledWith("app-preferences-changed", expect.any(Function));
  const saved = { ...initial, notifyAppUpdates: false };
  const newer = { ...saved, autoConfirmSyncedHostKeys: false };
  let stale!: (prefs: AppPreferences) => void;
  let finish!: (prefs: AppPreferences) => void;
  ipc.invoke.mockReturnValueOnce(new Promise(resolve => { stale = resolve; }))
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(newer);
  const first = changed();
  const saving = render()!.onChange("notifyAppUpdates", false);
  await changed();
  await changed();
  expect(ipc.invoke).toHaveBeenLastCalledWith("save_app_preferences", { change: { notifyAppUpdates: false } });
  finish(saved);
  await saving;
  stale(initial);
  await first;
  expect(render()?.values).toEqual(newer);
  expect(ipc.invoke).toHaveBeenCalledTimes(4);
  hookDriver.reset();
  await changed();
  window.dispatchEvent(new Event("focus"));
  expect(ipc.invoke).toHaveBeenCalledTimes(4);
  expect(stop).toHaveBeenCalledOnce();
});

it("ignores a listener which resolves after its window unmounts", async () => {
  render();
  hookDriver.reset();
  await Promise.resolve();
  expect(stop).toHaveBeenCalledOnce();
  expect(ipc.invoke).not.toHaveBeenCalled();
});
