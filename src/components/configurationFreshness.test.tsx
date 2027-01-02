import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isValidElement, type ReactNode } from "react";
import { hookDriver } from "../test/hookDriver";
import { ScriptLibraryPanel } from "./ScriptLibraryPanel";
import { TmuxPanel } from "./TmuxPanel";
import type { TmuxAction } from "./TmuxDialog";
import { HostManagerPanel } from "./HostManagerPanel";
import { CronPanel } from "./CronPanel";
import { ConnectionManagerPage } from "./ConnectionManagerPage";
import { AccessButton, accessLabel } from "./McpAccess";
import { McpSettingsPanel } from "./McpSettingsPanel";
import { McpGroupNotice } from "./McpGroupNotice";
import { useConnectionFingerprints } from "./connection-manager/ConnectionFingerprints";
import { SavedGroupPanel } from "./connection-manager/SavedConnectionGroup";
import { AboutPanel } from "./connection-manager/AboutPanel";
import { AppUpdateDialog } from "./AppUpdateDialog";
import { useAppUpdate } from "../hooks/useAppUpdate";
import { useAppPreferences } from "../hooks/useAppPreferences";
import { SyncSettingsPanel } from "./SyncSettingsPanel";
import { useConfigSync, type ConfigSync } from "../hooks/useConfigSync";
import type { AiConnectionIdRecord, AiPolicy, ConnectionPayload, CronEntry, ScriptLibraryItem } from "../types";

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), openUrl: vi.fn(), confirm: vi.fn(), message: { error: vi.fn(), success: vi.fn() } }));
vi.mock("react", async (original) => {
  const { react } = (await import("../test/hookDriver")).hookDriver;
  return { ...await original<typeof import("react")>(), ...react, useLayoutEffect: react.useEffect,
    useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read() };
});
vi.mock("antd", async (original) => {
  const ant = await original<typeof import("antd")>();
  return { ...ant, App: { useApp: () => ({ message: ipc.message }) },
    Form: Object.assign(() => null, ant.Form, { useForm: () => [form] }) };
});
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: async () => "0.9.2" }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: ipc.openUrl }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({
  onDragDropEvent: async () => () => {}, onFocusChanged: async () => () => {},
}) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("../utils/workspaceActivity", () => ({
  useWorkspaceActive: () => true,
  useWorkspaceVisible: () => !document.hidden,
}));
vi.mock("../utils/tabScopedModal", () => ({
  ScopedModal: "modal", WorkspaceContainerProvider: "provider", useScopedModal: () => ({ confirm: ipc.confirm }),
}));

let fields: Record<string, unknown>;
const form = {
  setFieldsValue: (next: typeof fields) => Object.assign(fields, next),
  getFieldsValue: () => ({ ...fields }),
  validateFields: async () => ({ ...fields }),
  resetFields: () => { fields = {}; },
};

type Props = Record<string, unknown>;
function find(node: ReactNode, predicate: (props: Props) => boolean): Props | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = find(child, predicate);
      if (match) return match;
    }
  }
  if (!isValidElement<Props>(node)) return;
  return predicate(node.props) ? node.props : find(node.props.children as ReactNode, predicate);
}
function element<T>(node: ReactNode, predicate: (props: Props) => boolean) {
  const props = find(node, predicate);
  if (!props) throw new Error("Expected element was missing");
  return props as T;
}
function click(node: ReactNode, predicate: (props: Props) => boolean) {
  element<{ onClick: () => void }>(node, predicate).onClick();
}
beforeEach(() => {
  fields = {};
  vi.stubGlobal("window", Object.assign(new EventTarget(), { setInterval, clearInterval }));
  vi.stubGlobal("document", new EventTarget());
});
afterEach(() => { hookDriver.reset(); vi.resetAllMocks(); vi.unstubAllGlobals(); });

async function tmuxManager() {
  const connection = { host: "demo.example.org", port: 22, username: "demo" } as ConnectionPayload;
  const session = {
    serverPid: 11, id: 0, name: "dev", clientPids: [19], windows: [
      { id: 7, index: 0, active: true, name: "logs", command: "tail" },
      { id: 8, index: 1, active: false, name: "shell", command: "zsh" },
    ],
  };
  ipc.invoke.mockImplementation(async (cmd) => {
    if (cmd === "tmux_list") return { installed: true, sessions: [structuredClone(session)] };
  });
  const onAttach = vi.fn();
  const render = () => hookDriver.render(() => TmuxPanel({ connection, tabs: [], onAttach, onInstall: vi.fn() }));
  const dialog = () => element<{ action: TmuxAction; onSubmit: (fields: {}) => void }>(render(), (p) => "onSubmit" in p && "action" in p);
  render();
  await vi.waitFor(() => expect(find(render(), (p) => p.className === "tmux-window-open")).toBeDefined());
  return { render, session, dialog, onAttach };
}

it("rechecks the current tmux window before switching a shared session", async () => {
  const { render, session, dialog, onAttach } = await tmuxManager();
  session.windows[0].active = false;
  session.windows[1].active = true;
  click(render(), (p) => p.className === "tmux-window-open");
  await vi.waitFor(() => expect(dialog().action.kind).toBe("select"));
  expect(onAttach).not.toHaveBeenCalled();
  dialog().onSubmit({});
  await vi.waitFor(() => expect(onAttach).toHaveBeenCalledOnce());
  expect(ipc.invoke).toHaveBeenCalledWith("tmux_window_select", {
    request: expect.objectContaining({ window: 7, session: 0 }),
  });
});

it("reconfirms the last tmux window and never closes a reused ID after a server restart", async () => {
  const { render, session, dialog } = await tmuxManager();
  const { menu } = element<{ menu: { onClick: (info: { key: string }) => void } }>(render(), (p) => Boolean(p.menu));
  menu.onClick({ key: "close" });
  session.windows.pop();
  dialog().onSubmit({});
  await vi.waitFor(() => expect(dialog().action).toMatchObject({ kind: "close", session: { windows: session.windows } }));
  session.serverPid++;
  dialog().onSubmit({});
  await vi.waitFor(() => expect(ipc.message.error).toHaveBeenCalledWith("原会话已结束，请重新选择"));
  expect(ipc.invoke.mock.calls.some(([cmd]) => cmd === "tmux_window_kill")).toBe(false);
});

const script: ScriptLibraryItem = { id: "a", name: "Demo", content: "old", description: "", sortOrder: 0, createdAt: 1, updatedAt: 1 };
function scriptManager(data = [script]) {
  const state = { data, loaded: true, loading: false, refresh: async () => {} };
  const save = vi.fn();
  const render = () => hookDriver.render(() => ScriptLibraryPanel({ state, onSaveScripts: save }));
  const table = element<{
    dataSource: ScriptLibraryItem[];
    columns: { render: (value: undefined, row: ScriptLibraryItem, index: number) => ReactNode }[];
  }>(render(), (p) => Array.isArray(p.columns));
  const editor = () => element<{ open: boolean; onSave: () => void }>(render(), (p) => "editing" in p && "onSave" in p);
  return { state, editor, save, render, table };
}
function scriptEditor() {
  const manager = scriptManager();
  const { columns } = manager.table;
  click(columns[columns.length - 1].render(undefined, script, 0), (p) => p["aria-label"] === "编辑脚本");
  return manager;
}
it("scrolls during a script drag, cancels on Escape, and only saves on a valid drop", () => {
  const second = { ...script, id: "b", sortOrder: 1 };
  const { table, save } = scriptManager([script, second]);
  const handle = table.columns[0].render(undefined, script, 0);
  const { onMouseDown } = element<{ onMouseDown: (e: unknown) => void }>(handle, (p) => "onMouseDown" in p);
  const row = { dataset: { rowKey: second.id }, getBoundingClientRect: () => ({ top: 80, height: 20 }) };
  const root = {
    scrollTop: 0, contains: (node: unknown) => node === row,
    getBoundingClientRect: () => ({ top: 0, bottom: 100, left: 0, right: 300 }),
  };
  vi.stubGlobal("document", { elementFromPoint: () => ({ closest: () => row }) });
  const frame = vi.fn().mockReturnValue(1);
  const cancel = vi.fn();
  vi.stubGlobal("requestAnimationFrame", frame);
  vi.stubGlobal("cancelAnimationFrame", cancel);
  const pointer = { button: 0, clientX: 10, clientY: 95 };
  function drag() {
    onMouseDown({ ...pointer, clientY: 10, currentTarget: { closest: () => root }, preventDefault: vi.fn() });
    window.dispatchEvent(Object.assign(new Event("mousemove"), pointer));
  }
  drag();
  frame.mock.calls[0][0]();
  expect(root.scrollTop).toBeGreaterThan(0);
  window.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
  window.dispatchEvent(Object.assign(new Event("mouseup"), pointer));
  expect(cancel).toHaveBeenCalledWith(1);
  expect(save).not.toHaveBeenCalled();
  drag();
  window.dispatchEvent(Object.assign(new Event("mouseup"), pointer));
  expect(save).toHaveBeenCalledOnce();
  expect(save).toHaveBeenCalledWith([{ ...second, sortOrder: 0 }, { ...script, sortOrder: 1 }]);
});
it("moves scripts in display order when old ranks are tied and preserves their contents", () => {
  const recent = { ...script, id: "b", createdAt: 2 };
  const last = { ...script, id: "c", content: "other", sortOrder: 9 };
  const { save, table } = scriptManager([script, recent, last]);
  const handle = table.columns[0].render(undefined, table.dataSource[0], 0);
  const { onKeyDown } = element<{ onKeyDown: (e: { key: string; preventDefault: () => void }) => void }>(
    handle, (p) => "onKeyDown" in p,
  );
  onKeyDown({ key: "ArrowUp", preventDefault: vi.fn() });
  expect(save).not.toHaveBeenCalled();
  onKeyDown({ key: "ArrowDown", preventDefault: vi.fn() });
  expect(save).toHaveBeenCalledWith([script, { ...recent, sortOrder: 1 }, { ...last, sortOrder: 2 }]);
});
it("adds a new script after the last visible script without renumbering existing ones", async () => {
  const last = { ...script, id: "b", sortOrder: 12 };
  const { editor, save, render } = scriptManager([last, script]);
  click(render().props.actions, (p) => p.children === "添加脚本");
  fields = { name: "New", content: "df -h" };
  editor().onSave();
  await vi.waitFor(() => expect(save).toHaveBeenCalledWith([script, last, expect.objectContaining({ name: "New", sortOrder: 13 })]));
});
it("keeps a synced position when saving a dirty script without duplicating it", async () => {
  const { state, editor, save } = scriptEditor();
  fields.content = "draft";
  state.data = [{ ...script, sortOrder: 7 }];
  editor().onSave();
  await vi.waitFor(() => expect(save).toHaveBeenCalledWith([expect.objectContaining({ id: script.id, content: "draft", sortOrder: 7 })]));
});
it("refreshes an untouched script and closes it on deletion without saving a copy", () => {
  const { state, editor, save } = scriptEditor();
  state.data = [{ ...script, content: "new" }];
  expect(editor().open).toBe(true);
  expect(fields.content).toBe("new");
  state.data = [];
  expect(editor().open).toBe(false);
  expect(save).not.toHaveBeenCalled();
});
it.each([true, false])("keeps a dirty script as a separate draft after a concurrent change (deleted=%s)", async (deleted) => {
  const { state, editor, save } = scriptEditor();
  fields.content = "draft";
  state.data = deleted ? [] : [{ ...script, content: "synced" }];
  editor().onSave();
  await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
  const rows = save.mock.calls[0][0] as ScriptLibraryItem[];
  expect(rows.filter((row) => row.id === script.id)).toEqual(state.data);
  expect(rows.find((row) => row.id !== script.id)?.content).toBe("draft");
});

const updates = { autoDownloadUpdates: true, notifyAppUpdates: true };

it("downloads once at startup, shows progress and waits for confirmation even after deferring", async () => {
  const persist = vi.fn();
  let finish!: (value: unknown) => void;
  ipc.invoke.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const render = () => hookDriver.render(() => {
    const updater = useAppUpdate(updates, false, persist);
    return { updater, about: AboutPanel({ updater }), dialog: AppUpdateDialog({ updater }) };
  });
  expect(find(render().about, (p) => p.loading === true)).toBeDefined();
  const [command, { automatic, progress }] = ipc.invoke.mock.calls[0];
  expect([command, automatic]).toEqual(["check_app_update", true]);
  progress.onmessage({ version: "0.10.0", percent: 73 });
  expect(render().updater.state).toMatchObject({ status: "downloading", percent: 73 });
  progress.onmessage({ version: "0.10.0", percent: 76, resumed: false,
    retry: { reason: "下载超时", attempt: 1, limit: 3, seconds: 1 } });
  const retry = render();
  expect(find(retry.about, (p) => p.title === "下载超时，1 秒后自动重试（1/3）")).toBeDefined();
  expect(retry.updater.state).toMatchObject({ status: "downloading", percent: 76 });
  expect(retry.dialog).toBeNull();
  await retry.updater.check();
  expect(ipc.invoke).toHaveBeenCalledOnce();
  progress.onmessage({ version: "0.10.0", percent: 80, resumed: true, retry: null });
  expect(find(render().about, (p) => p.title === "正在续传 StarSSH v0.10.0…")).toBeDefined();
  progress.onmessage({ version: "0.10.0", percent: 100 });
  expect(find(render().about, (p) => p.title === "正在验证安装包签名…")).toBeDefined();
  expect(render().dialog).toBeNull();
  finish({ status: "ready", version: "0.10.0" });
  await vi.waitFor(() => expect(render().dialog?.props.cancelText).toBe("稍后"));
  render().dialog?.props.onCancel();
  expect(render().dialog).toBeNull();
  await render().updater.install();
  expect(ipc.invoke).toHaveBeenCalledOnce();
  expect(persist).not.toHaveBeenCalled();
  click(render().about, (p) => p.children === "安装并重启");
  const confirm = render().dialog?.props.onOk;
  await Promise.all([confirm(), confirm()]);
  expect(persist).toHaveBeenCalledOnce();
  expect(ipc.invoke).toHaveBeenCalledTimes(2);
  expect(ipc.invoke).toHaveBeenLastCalledWith("install_app_update", { version: "0.10.0" });
  expect(ipc.openUrl).not.toHaveBeenCalled();
});

it("blocks restart for active transfers or unsaved editors and handles an installation failure", async () => {
  const persist = vi.fn();
  const render = (transferring = false) => hookDriver.render(() => useAppUpdate(updates, transferring, persist));
  ipc.invoke.mockResolvedValueOnce({ status: "ready", version: "0.10.0" }).mockRejectedValueOnce("安装未完成");
  await vi.waitFor(() => expect(render(true).prompt).toBe(true));
  await render(true).install();
  const clean = render().markDirtyEditor();
  await render().install();
  expect(persist).not.toHaveBeenCalled();
  clean();
  await render().install();
  expect(render().state).toEqual({ status: "error", message: "安装未完成" });
  expect(AppUpdateDialog({ updater: render() })?.props.okText).toBe("重新检查");
});

it("saves the two host key preferences independently", async () => {
  const initial = { autoConfirmSyncedHostKeys: true, autoConfirmNewAiHostKeys: false, notifyAiAuthentication: true };
  const manual = { ...initial, autoConfirmSyncedHostKeys: false };
  const aiOnly = { ...manual, autoConfirmNewAiHostKeys: true };
  ipc.invoke.mockResolvedValueOnce(initial).mockResolvedValueOnce(manual).mockResolvedValueOnce(aiOnly);
  const render = () => hookDriver.render(() => useAppPreferences());
  await vi.waitFor(() => expect(render()?.values).toEqual(initial));
  await render()!.onChange("autoConfirmSyncedHostKeys", false);
  expect(ipc.invoke).toHaveBeenLastCalledWith("save_app_preferences", { change: { autoConfirmSyncedHostKeys: false } });
  expect(render()?.values).toEqual(manual);
  await render()!.onChange("autoConfirmNewAiHostKeys", true);
  expect(ipc.invoke).toHaveBeenLastCalledWith("save_app_preferences", { change: { autoConfirmNewAiHostKeys: true } });
  expect(render()?.values).toEqual(aiOnly);
  ipc.invoke.mockResolvedValueOnce(manual);
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(render()?.values).toEqual(manual));
});

it("keeps automatic trust and update checks off if the preferences request fails", async () => {
  ipc.invoke.mockRejectedValueOnce("preferences unavailable");
  const render = () => hookDriver.render(() => useAppPreferences());
  await vi.waitFor(() => expect(render()?.values).toMatchObject({
    autoDownloadUpdates: false, autoConfirmSyncedHostKeys: false, autoConfirmNewAiHostKeys: false, reduceAiConfirmations: false, allowAiSshFallback: false,
  }));
  expect(ipc.message.error).toHaveBeenCalledOnce();
});

it("respects disabled startup checks, allows retry and distinguishes unpublished builds", async () => {
  const render = () => hookDriver.render(() => AboutPanel({ updater: useAppUpdate({ ...updates, autoDownloadUpdates: false }, false, vi.fn()) }));
  ipc.invoke.mockRejectedValueOnce("无法连接 GitHub").mockResolvedValueOnce({ status: "unpublished" });
  await vi.waitFor(() => expect(find(render(), (p) => p.children === "v0.9.2")).toBeDefined());
  expect(ipc.invoke).not.toHaveBeenCalled();
  click(render(), (p) => p.children === "检查更新");
  expect(ipc.invoke).toHaveBeenCalledWith("check_app_update", expect.objectContaining({ automatic: false }));
  await vi.waitFor(() => expect(find(render(), (p) => p.type === "error" && p.title === "无法连接 GitHub")).toBeDefined());
  click(render(), (p) => p.children === "检查更新");
  await vi.waitFor(() => expect(find(render(), (p) => String(p.title).includes("暂未发布正式版"))).toBeDefined());
  expect(ipc.openUrl).not.toHaveBeenCalled();
});

it("keeps the selected host on unrelated uploads but rejects a new fingerprint and an account change", async () => {
  const connections = [{ id: "one", host: "example.com", port: 22, name: "First" }] as Parameters<typeof useConnectionFingerprints>[2];
  const row = { id: "one", name: "First", endpoint: "[example.com]:22", fingerprint: "key", eligible: true };
  const status = { username: "demo", server: "local", revision: 1 };
  const action = vi.fn(async () => ({ profile: "account", rows: [{ ...row }] }));
  const sync = { status, action, changeNumber: 1 } as unknown as ConfigSync;
  const render = () => hookDriver.render(() => useConnectionFingerprints(true, sync, connections));
  const selection = () => find(render().dialog, (p) => "selection" in p);
  await vi.waitFor(() => expect(render().pendingCount).toBe(1));
  click(render().review(connections[0]), (p) => p.className === "fingerprint-button");
  expect(selection()?.stale).toBe(false);
  status.revision++;
  await vi.waitFor(() => expect(selection()).toMatchObject({ loading: false, stale: false }));
  expect(action).toHaveBeenCalledTimes(2);
  row.fingerprint = "changed";
  sync.changeNumber++;
  await vi.waitFor(() => expect(selection()?.stale).toBe(true));
  status.username = "other";
  expect(selection()).toBeUndefined();
});

it("keeps the security dialog across section switches and closes it for a different sync account", () => {
  ipc.invoke.mockImplementation(async (cmd) => cmd === "connection_group_catalog" ? { groups: [""], ids: {} } : []);
  const sync = { status: { username: "demo", server: "local" }, action: vi.fn() };
  const props = { active: true, activeSection: "sync", savedConnections: [], recentConnections: [], sync, form, updater: {} } as unknown as Parameters<typeof ConnectionManagerPage>[0];
  const render = () => hookDriver.render(() => ConnectionManagerPage(props));
  element<{ onOpenSecurity: () => void }>(render(), (p) => "onOpenSecurity" in p).onOpenSecurity();
  const dialog = () => find(render(), (p) => p.sync === sync && "onClose" in p);
  expect(dialog()).toBeDefined();
  props.activeSection = "connections";
  expect(dialog()).toBeDefined();
  sync.status.username = "other";
  expect(dialog()).toBeUndefined();
});

function isGroupPanel(name: string) {
  return (p: Props) => "onManageGroupMcp" in p && (p.group as { name: string }).name === name;
}

function groupPanel(page: ReactNode, name: string) {
  return element<Parameters<typeof SavedGroupPanel>[0]>(page, isGroupPanel(name));
}

function groupedConnections() {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) });
  const base = { port: 22, username: "demo", notes: "", group: "Lab", order: 0 };
  const shared = { ...base, id: "one", name: "Gateway", host: "one.example.org", defaultGroupOrder: 0 };
  const second = { ...base, id: "two", name: "Web", host: "two.example.org", order: 1 };
  const third = { ...base, id: "three", name: "Logs", host: "three.example.org", group: "" };
  const rows = [shared, second].map(({ id, name, host }) => ({
    id, name, endpoint: `[${host}]:22`, fingerprint: id, eligible: true,
  }));
  const sync = { status: { username: "demo", server: "local" }, action: async () => ({ profile: "demo", rows }) };
  ipc.invoke.mockImplementation(async (cmd) => cmd === "connection_group_catalog"
    ? { groups: ["", "Lab"], ids: { Lab: "lab-id" } } : []);
  const props = { active: true, activeSection: "connections", savedConnections: [shared, second, third],
    recentConnections: [], sync, form, updater: {} } as unknown as Parameters<typeof ConnectionManagerPage>[0];
  const render = () => hookDriver.render(() => ConnectionManagerPage(props));
  const search = (value: string) => element<{ onChange: (event: { target: { value: string } }) => void }>(
    render(), (p) => p["aria-label"] === "搜索已保存连接",
  ).onChange({ target: { value } });
  return { render, search, shared, second, rows };
}

it("shows grouped connections by default and restores collapsed groups after searching", () => {
  const { render, search, shared, second } = groupedConnections();
  const header = element<{ actions: ReactNode; subtitle: string }>(render(), (p) => p.section === "connections");
  expect(header.subtitle).toBe("3 个连接 · 2 个分组");
  expect(find(header.actions, (p) => p.children === "新建分组")).toBeDefined();
  expect(find(header.actions, (p) => p.children === "分组管理")).toBeUndefined();
  expect(groupPanel(render(), "").expanded).toBe(true);
  const lab = groupPanel(render(), "Lab");
  expect(lab.expanded).toBe(true);
  expect(lab.onGroupDragMouseDown).toBeTypeOf("function");
  lab.onToggle();
  expect(groupPanel(render(), "Lab").expanded).toBe(false);
  search("GATEWAY");
  for (const name of ["", "Lab"]) {
    const panel = groupPanel(render(), name);
    expect(panel.expanded).toBe(true);
    expect(panel.onGroupDragMouseDown).toBeUndefined();
    expect(panel.group.connections).toEqual([shared]);
    expect(panel.group.totalCount).toBe(2);
    expect(find(SavedGroupPanel(panel), (p) => p.className === "group-count")?.children).toBe("1 / 2");
  }
  groupPanel(render(), "").onToggle();
  expect(groupPanel(render(), "").expanded).toBe(false);
  search("lab");
  expect(groupPanel(render(), "Lab").group.connections).toEqual([shared, second]);
  expect(find(render(), isGroupPanel(""))).toBeUndefined();
  search("");
  expect(groupPanel(render(), "Lab").expanded).toBe(false);
  expect(groupPanel(render(), "").expanded).toBe(true);
  hookDriver.reset();
  expect(groupPanel(render(), "Lab").expanded).toBe(false);
  expect(groupPanel(render(), "").expanded).toBe(true);
});

it("collapses or expands all groups and opens rename from a named group header", () => {
  const { render } = groupedConnections();
  click(render(), (p) => p.children === "全部折叠");
  for (const name of ["", "Lab"]) expect(groupPanel(render(), name).expanded).toBe(false);
  click(render(), (p) => p.children === "全部展开");
  for (const name of ["", "Lab"]) expect(groupPanel(render(), name).expanded).toBe(true);
  click(SavedGroupPanel(groupPanel(render(), "Lab")), (p) => p["aria-label"] === "重命名分组 Lab");
  expect(find(render(), (p) => p.title === "重命名分组")?.open).toBe(true);
  expect(find(render(), (p) => p["aria-label"] === "分组名称")?.value).toBe("Lab");
});

it("only forgets an empty group's collapsed state after deletion succeeds", async () => {
  const onDeleteGroup = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  ipc.invoke.mockImplementation(async (cmd) => cmd === "connection_group_catalog"
    ? { groups: ["", "Archive"], ids: {} } : []);
  const props = { active: true, activeSection: "connections", savedConnections: [], recentConnections: [],
    sync: { action: vi.fn() }, form, updater: {}, onDeleteGroup } as unknown as Parameters<typeof ConnectionManagerPage>[0];
  const render = () => hookDriver.render(() => ConnectionManagerPage(props));
  const archive = () => groupPanel(render(), "Archive");
  await vi.waitFor(() => expect(archive().expanded).toBe(true));
  archive().onToggle();
  await archive().onDeleteGroup("Archive");
  expect(archive().expanded).toBe(false);
  await archive().onDeleteGroup("Archive");
  expect(archive().expanded).toBe(true);
});

it("counts shared connections once and reviews each matching host once across groups", async () => {
  const { render, shared, second, rows } = groupedConnections();
  const pending = () => find(render(), (p) => p.className === "fingerprint-filter");
  await vi.waitFor(() => expect(pending()).toBeDefined());
  expect(pending()?.children).toBe("需核对 2");
  click(render(), (p) => p.className === "fingerprint-filter");
  expect(groupPanel(render(), "").group.connections).toEqual([shared]);
  expect(groupPanel(render(), "Lab").group.connections).toEqual([shared, second]);
  click(render(), (p) => p.children === "批量核对");
  expect(find(render(), (p) => "selection" in p)?.selection).toEqual({ profile: "demo", rows });
});

it("offers MCP for the empty default group without enabling rename", async () => {
  ipc.invoke.mockImplementation(async (cmd) => cmd === "connection_group_catalog"
    ? { groups: [""], ids: {} } : []);
  const props = { active: true, activeSection: "connections", savedConnections: [], recentConnections: [], sync: { action: vi.fn() }, form, updater: {} } as unknown as Parameters<typeof ConnectionManagerPage>[0];
  const render = () => hookDriver.render(() => ConnectionManagerPage(props));
  const header = SavedGroupPanel(groupPanel(render(), ""));
  expect(find(header, (p) => p["aria-label"] === "重命名分组 默认分组")).toBeUndefined();
  expect(find(header, (p) => p["aria-label"] === "管理分组 默认分组 的 MCP 连接 ID")).toBeDefined();
  type Menu = { menu: { items: Array<{ key: string; disabled: boolean; onClick: () => void }> } };
  const { menu } = element<Menu>(header, (p) => "menu" in p);
  expect(menu.items.find((item) => item.key === "rename")?.disabled).toBe(true);
  const mcp = menu.items.find((item) => item.key === "mcp")!;
  expect(mcp.disabled).toBeFalsy();
  mcp.onClick();
  await vi.waitFor(() => expect(find(render(), (p) => "controller" in p)?.target).toEqual({ group: "" }));
});

it("distinguishes an unselected MCP target from the default group and warns before creation", () => {
  const createGroup = vi.fn();
  const controller = { items: [], createGroup } as unknown as Parameters<typeof McpSettingsPanel>[0]["connectionIds"];
  const render = () => hookDriver.render(() => McpSettingsPanel({
    active: false, savedConnections: [], groupNames: [""], connectionIds: controller,
  }));
  const tabs = element<{ items: { children: ReactNode }[] }>(render(), (p) => Array.isArray(p.items));
  click(tabs.items[1].children, (p) => p.children === "生成 ID");
  type Dialog = { okButtonProps: { disabled: boolean }; onOk: () => void };
  const dialog = () => element<Dialog>(render(), (p) => p.title === "生成 AI 连接 ID");
  expect(dialog().okButtonProps.disabled).toBe(true);
  const select = element<{ onChange: (target: string) => void; options: unknown[] }>(render(), (p) => p.placeholder === "选择分组");
  expect(select.options).toEqual([{ value: "", label: "默认分组" }]);
  select.onChange("");
  const notice = element<Parameters<typeof McpGroupNotice>[0]>(render(), (p) => p.group === "");
  expect(find(McpGroupNotice(notice), (p) => p.type === "warning")?.title).toContain("升级所有同步设备");
  expect(dialog().okButtonProps.disabled).toBe(false);
  dialog().onOk();
  expect(createGroup).toHaveBeenCalledWith("", "", "inspect");
});

function openAccess(item: AiConnectionIdRecord) {
  const refresh = vi.fn().mockResolvedValue(undefined);
  const render = () => hookDriver.render(() => AccessButton({ item, disabled: false, refresh }));
  click(render(), p => p.children === "管理权限");
  return {
    render,
    mode: () => element<{ mode: string; onChange: (mode: AiPolicy["mode"]) => void }>(render(), p => "mode" in p),
    auto: () => element<{ checked: boolean; disabled: boolean; onChange: (checked: boolean) => void }>(render(), p => p["aria-label"] === "自动同意管理请求"),
    dialog: () => element<{ okButtonProps: { disabled: boolean }; onOk: () => void }>(render(), p => p.className === "mcp-access-modal"),
  };
}

it("keeps raw SSH independent of management mode and saves against the original grant", async () => {
  const item = { id: "id", label: "demo", enabled: true, connectionId: "conn", createdAt: 1 };
  const { render, mode, dialog } = openAccess(item);
  const raw = () => element<{ checked: boolean; onChange: (enabled: boolean) => void }>(render(), p => p["aria-label"] === "原始 SSH 和 SFTP");
  expect(mode().mode).toBe("off");
  expect(raw().checked).toBe(true);
  mode().onChange("inspect");
  expect(raw().checked).toBe(true);
  expect(find(render(), p => String(p.text).includes("当前并非只读"))).toBeDefined();
  raw().onChange(false);
  expect(find(render(), p => String(p.text).includes("请手动断开"))).toBeDefined();
  expect(ipc.invoke).not.toHaveBeenCalled();
  dialog().onOk();
  expect(find(render(), p => p.className === "mcp-access-fields")?.inert).toBe(true);
  expect(ipc.invoke).toHaveBeenCalledWith("set_ai_management", {
    id: item.id, expected: item, policy: { mode: "inspect", raw: false, autoApprove: false, actions: [] },
  });
  await vi.waitFor(() => expect(find(render(), p => p.className === "mcp-access-modal")?.open).toBe(false));
});

it("requires an explicit opt-in for a legacy full grant and leaves raw SSH unchanged", async () => {
  const item: AiConnectionIdRecord = {
    id: "id", label: "demo", enabled: true, connectionId: "conn", createdAt: 1,
    management: { mode: "full", raw: true, device: true, actions: [] },
  };
  const { render, auto, dialog } = openAccess(item);
  expect(auto()).toMatchObject({ checked: false, disabled: false });
  auto().onChange(true);
  expect(find(render(), p => String(p.text).includes("已授权的敏感操作"))).toBeDefined();
  expect(item.management?.autoApprove).toBeUndefined();
  expect(ipc.invoke).not.toHaveBeenCalled();
  dialog().onOk();
  expect(ipc.invoke).toHaveBeenCalledWith("set_ai_management", {
    id: item.id, expected: item, policy: { ...item.management, autoApprove: true },
  });
  await vi.waitFor(() => expect(find(render(), p => p.className === "mcp-access-modal")?.open).toBe(false));
});

it.each(["off", "inspect", "operate"] as const)("clears auto-approval when saving %s access", async mode => {
  const item: AiConnectionIdRecord = {
    id: "id", group: "", label: "demo", enabled: true, connectionId: "", createdAt: 1,
    management: { mode: "full", raw: false, autoApprove: true, actions: [] },
  };
  const access = openAccess(item);
  expect(access.auto().checked).toBe(true);
  expect(accessLabel(item.management)).toContain("自动同意");
  expect(find(access.render(), p => String(p.text).includes("后续加入的服务器"))).toBeDefined();
  access.mode().onChange(mode);
  expect(access.auto()).toMatchObject({ checked: false, disabled: true });
  access.dialog().onOk();
  expect(ipc.invoke).toHaveBeenCalledWith("set_ai_management", {
    id: item.id, expected: item, policy: { ...item.management, mode, autoApprove: false },
  });
  await vi.waitFor(() => expect(find(access.render(), p => p.className === "mcp-access-modal")?.open).toBe(false));
});

it("preserves custom selections across modes and requires a complete catalog and prerequisites to save", async () => {
  const item: AiConnectionIdRecord = {
    id: "id", group: "", label: "demo", enabled: true, connectionId: "", createdAt: 1,
    management: { mode: "custom", raw: false, actions: ["store.install"], generation: "v1" },
  };
  ipc.invoke.mockResolvedValue({ actions: [
    { name: "key.list", target: "local", requires: [] },
    { name: "store.install", target: "server", requires: ["store.status", "store.catalog"] },
    { name: "store.status", requires: [] }, { name: "store.catalog", requires: [] },
  ] });
  const { render, mode, dialog, auto } = openAccess(item);
  expect(dialog().okButtonProps.disabled).toBe(true);
  dialog().onOk();
  expect(ipc.invoke.mock.calls.map(([command]) => command)).toEqual(["management_options"]);
  await vi.waitFor(() => expect(find(render(), p => p.children === "补齐操作")).toBeDefined());
  expect(dialog().okButtonProps.disabled).toBe(true);
  const actions = element<{ options: { name: string }[] }>(render(), p => "options" in p && "selected" in p);
  expect(actions.options.map(action => action.name)).toEqual(["store.install", "store.status", "store.catalog"]);
  expect(find(render(), p => p.children === "允许申请使用本机资源")).toBeUndefined();
  click(render(), p => p.children === "补齐操作");
  auto().onChange(true);
  mode().onChange("full");
  expect(auto().checked).toBe(false);
  mode().onChange("custom");
  await vi.waitFor(() => expect(dialog().okButtonProps.disabled).toBe(false));
  expect(auto().disabled).toBe(false);
  auto().onChange(true);
  dialog().onOk();
  expect(ipc.invoke).toHaveBeenCalledWith("set_ai_management", {
    id: item.id, expected: item, policy: { ...item.management, autoApprove: true, actions: ["store.install", "store.status", "store.catalog"] },
  });
  expect(item.management?.actions).toEqual(["store.install"]);
});

it("keeps an open MCP dialog on its group across a rename and closes it after deletion", async () => {
  let name = "old";
  let refreshKey = 0;
  ipc.invoke.mockImplementation(async (cmd) => cmd === "connection_group_catalog"
    ? { groups: name ? [name] : [], ids: name ? { [name]: "same-id" } : {} } : []);
  const props = { active: true, activeSection: "connections", savedConnections: [], recentConnections: [], sync: { action: vi.fn() }, form, updater: {} } as unknown as Parameters<typeof ConnectionManagerPage>[0];
  const render = () => hookDriver.render(() => ConnectionManagerPage({ ...props, refreshKey }));
  const panel = await vi.waitFor(() => groupPanel(render(), name));
  click(SavedGroupPanel(panel), (p) => p["aria-label"] === "管理分组 old 的 MCP 连接 ID");
  type Target = { target: { group: string } };
  const dialog = () => find(render(), (p) => "controller" in p && "target" in p) as Target | undefined;
  expect(dialog()?.target.group).toBe("old");
  name = "new";
  refreshKey++;
  await vi.waitFor(() => expect(dialog()?.target.group).toBe("new"));
  name = "";
  refreshKey++;
  await vi.waitFor(() => expect(dialog()?.target.group).toBeUndefined());
});

it("submits the exact hosts bytes and keeps the draft when a concurrent edit is detected", async () => {
  const original = "# note\r\n127.0.0.1    localhost\r\n";
  const connection = {} as ConnectionPayload;
  ipc.invoke.mockImplementation(async (cmd) => {
    if (cmd === "file_read") return original;
    throw "远端配置已变更";
  });
  const render = () => hookDriver.render(() => HostManagerPanel({ connection }));
  const names = () => element<{ value: string; onChange: (e: { target: { value: string } }) => void }>(render(),
    (p) => p.placeholder === "localhost example.local");
  render();
  await vi.waitFor(() => expect(names().value).toBe("localhost"));
  names().onChange({ target: { value: "draft-host" } });
  click(render(), (p) => p.children === "保存");
  await vi.waitFor(() => expect(ipc.message.error).toHaveBeenCalledWith("远端配置已变更"));
  expect(ipc.invoke).toHaveBeenCalledWith("file_write", { request: expect.objectContaining({ expectedContent: original, content: expect.stringContaining("draft-host") }) });
  expect(names().value).toBe("draft-host");
});

it.each(["user", "file"])("compares the displayed %s crontab on toggle, add, edit and delete", async (kind) => {
  const connection = {} as ConnectionPayload;
  const entry: CronEntry = { raw: "* * * * * echo old", kind: "job", line: 1, disabled: false, command: "echo old" };
  const content = entry.raw + "\n";
  const target = { user: "test", path: "/etc/cron.d/example", entries: [entry], content };
  const command = kind === "file" ? "cron_save_file" : "cron_save_user";
  ipc.invoke.mockImplementation(async (cmd) => cmd === "cron_status" ? { installed: true } :
    { crontabs: kind === "user" ? [target] : [], files: kind === "file" ? [target] : [], periodic: [] });
  const render = () => hookDriver.render(() => CronPanel({ connection, onOpenPath: vi.fn() }));
  const card = () => element<{ onToggle: (row: CronEntry) => void; onAdd: () => void; onEdit: (row: CronEntry) => void; onDelete: (row: CronEntry) => void }>(
    render(), (p) => "onToggle" in p && "onDelete" in p);
  render();
  await vi.waitFor(() => expect(typeof card().onAdd).toBe("function"));
  card().onToggle(entry);
  for (const operation of ["add", "edit", "delete"]) {
    if (operation === "add") card().onAdd();
    else if (operation === "edit") card().onEdit(entry);
    else card().onDelete(entry);
    const [dialog] = ipc.confirm.mock.lastCall!;
    if (operation !== "delete") dialog.content.props.registerSubmit(async () => "0 1 * * * echo next");
    await dialog.onOk();
  }
  const writes = ipc.invoke.mock.calls.filter(([cmd]) => cmd === command);
  expect(writes).toHaveLength(4);
  for (const [, args] of writes) expect(args.request.expectedContent).toBe(content);
});

it("reloads expanded history and conflict details, and confirms the revision shown", async () => {
  const row = { id: "conflict", item: "script:a", name: "Demo" };
  const state = { username: "test", server: "local", mfa: false, revision: 1, pending: 0, lastSync: 1, conflicts: [row] };
  let marker = "old";
  let changes = 0;
  const action = vi.fn(async (name: string) => name === "history" ? [{ revision: state.revision, stamp: 1 }]
    : { version: marker, fields: [{ field: "name", current: marker, saved: "draft" }] });
  const render = () => hookDriver.render(() => {
    const outer = SyncSettingsPanel({ sync: { status: state, action, changeNumber: changes } as unknown as ConfigSync, onOpenSecurity: vi.fn() });
    const signedIn = outer.type as (props: typeof outer.props) => ReactNode;
    return signedIn(outer.props);
  });
  click(render(), (p) => p["aria-label"] === "版本历史");
  const list = element<{ renderItem: (conflict: typeof row) => ReactNode }>(render(), (p) => typeof p.header === "string" && p.header.startsWith("待处理冲突"));
  click(element<{actions: ReactNode}>(list.renderItem(row), (p) => "actions" in p).actions, (p) => p.children === "查看差异");
  const history = () => element<{ dataSource?: { revision: number }[] }>(render(), (p) => p.header === "最近五个版本").dataSource;
  const differences = () => find(render(), (p) => Array.isArray(p.dataSource) && p.dataSource[0]?.field === "name")?.dataSource;
  await vi.waitFor(() => expect(history()?.[0].revision).toBe(1));
  await vi.waitFor(() => expect(differences()).toMatchObject([{ current: "old" }]));
  state.revision = 2;
  marker = "synced";
  await vi.waitFor(() => expect(history()?.[0].revision).toBe(2));
  await vi.waitFor(() => expect(differences()).toMatchObject([{ current: "synced" }]));
  changes++;
  marker = "local-edit";
  await vi.waitFor(() => expect(differences()).toMatchObject([{ current: marker }]));
  const confirm = element<{ onConfirm: () => Promise<void> }>(render(), (p) => p.title === "将保留的版本应用到当前配置？");
  await confirm.onConfirm();
  expect(action).toHaveBeenCalledWith("resolve", { id: row.id, useSaved: true, version: marker });
});

it("keeps sync enabled on a network failure and returns to login after the session is revoked", async () => {
  vi.stubGlobal("localStorage", { removeItem() {} });
  vi.stubGlobal("navigator", { onLine: true });
  let signedIn = true;
  const account = { username: "test", server: "local", mfa: false, revision: 1, pending: 0, lastSync: 1, conflicts: [] };
  const run = vi.fn(async () => { throw new Error(signedIn ? "offline" : "sign in again"); });
  ipc.invoke.mockImplementation(async (cmd) => cmd === "sync_status" ? (signedIn ? account : null) : run());
  const render = () => hookDriver.render(() => useConfigSync(() => {}));
  render();
  await vi.waitFor(() => expect(render().status?.username).toBe("test"));
  await render().run();
  expect(render().status?.username).toBe("test");
  signedIn = false;
  await render().run();
  expect(render().status).toBeNull();
  await render().run();
  expect(run).toHaveBeenCalledTimes(2);
});
