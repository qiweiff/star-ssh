import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hookDriver } from "../test/hookDriver";
import type { ConnectionForm, SavedConnection, TerminalTab } from "../types";
import { initialConnectionFormValues, toConnectionPayload } from "../utils/connections";
import { connectionTarget } from "../utils/terminalSessions";
import { useConnectionManager } from "./useConnectionManager";

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), confirm: vi.fn(), warning: vi.fn() }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(), ...(await import("../test/hookDriver")).hookDriver.react,
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke }));
vi.mock("../utils/tabScopedModal", () => ({ useScopedModal: () => ({ confirm: ipc.confirm }) }));
vi.mock("./usePanelData", () => ({ usePanelData: () => ({ refresh: async () => [] }) }));
vi.mock("./useConfigSync", () => ({
  useConfigSync: (callback: typeof applied) => { applied = callback; return {}; },
}));
vi.mock("antd", () => ({
  App: { useApp: () => ({ message: { info: vi.fn(), error: vi.fn(), success: vi.fn(), warning: ipc.warning } }) },
  Form: { useForm: () => [form], useWatch: () => values.authType },
}));

const initial: SavedConnection = {
  ...toConnectionPayload({ ...initialConnectionFormValues, authType: "keyboardInteractive" }),
  id: "conn-test", name: "Test", group: "", notes: "", createdAt: 1, updatedAt: 1, order: 0,
};
const synced = { ...initial, totpSecret: "JBSWY3DPEHPK3PXP" };
let stored: SavedConnection;
let nextRead: Promise<SavedConnection[]> | undefined;
let applied: (profileChanged: boolean) => void;
let values: ConnectionForm;
const form = {
  getFieldsValue: () => values,
  getFieldValue: (field: keyof ConnectionForm) => values[field],
  setFieldsValue: (fields: Partial<ConnectionForm>) => Object.assign(values, structuredClone(fields)),
  setFieldValue: (field: keyof ConnectionForm, value: unknown) => Object.assign(values, { [field]: value }),
  resetFields: () => { values = structuredClone(initialConnectionFormValues); },
  validateFields: async () => structuredClone(values),
};
const tabs = { connect: vi.fn(), restoreWorkspace: vi.fn(), tabs: [] as TerminalTab[] };
function savedTab(connection: SavedConnection): TerminalTab {
  return {
    id: "tab-" + connection.id, title: "Renamed", target: connectionTarget(connection),
    connection, activeTerminalPaneId: "pane", terminalPanes: [],
  };
}
const showConfiguration = vi.fn();
let manager: ReturnType<typeof useConnectionManager>;
function render() {
  manager = hookDriver.render(() => useConnectionManager(tabs, true, showConfiguration, false));
}
async function settle() {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  render();
}

beforeEach(async () => {
  tabs.tabs = [];
  ipc.warning.mockClear();
  stored = initial;
  nextRead = undefined;
  form.resetFields();
  ipc.confirm.mockReset().mockResolvedValue(false);
  ipc.invoke.mockReset().mockImplementation(async (cmd, args) => {
    if (cmd === "list_saved_connections") {
      const pending = nextRead;
      nextRead = undefined;
      return pending ?? [structuredClone(stored)];
    }
    if (cmd === "save_connection") {
      if (args.expected?.totpSecret !== stored.totpSecret) throw "连接草稿版本已过期";
      return stored;
    }
    return [];
  });
  render();
  await settle();
});
afterEach(() => hookDriver.reset());

it("opens MCP for the requested tab's saved ID even when titles and endpoints match", async () => {
  const other = { ...initial, id: "other" };
  const tab = savedTab(initial);
  tabs.tabs = [savedTab(other), tab];
  expect(manager.canOpenTabMcp(tab)).toBe(true);
  expect(manager.canOpenTabMcp({ ...tab, connection: undefined, connectionId: initial.id })).toBe(true);
  expect(manager.canOpenTabMcp(tabs.tabs[0])).toBe(false);
  expect(manager.canOpenTabMcp({
    ...tab, connection: { ...initial, id: undefined, hostKeyConnectionId: initial.id },
  })).toBe(false);
  nextRead = Promise.resolve([other, { ...initial, name: "Fresh" }]);
  ipc.invoke.mockClear();
  await manager.openTabMcp(tab);
  render();
  expect(manager.pageProps.tabMcp?.connection).toMatchObject({ id: initial.id, name: "Fresh" });
  expect(ipc.invoke.mock.calls.map(([cmd]) => cmd)).toEqual(["list_saved_connections"]);
  manager.pageProps.tabMcp!.onClose();
  render();
  expect(manager.pageProps.tabMcp).toBeUndefined();
});

it("disables MCP on a restored tab until the SSH target matches its saved profile", () => {
  const tab = { ...savedTab(initial), connectionId: initial.id };
  expect(manager.canOpenTabMcp({ ...tab, target: "ops@old.example.org:22" })).toBe(false);
  expect(manager.canOpenTabMcp(tab)).toBe(true);
});

it.each([
  { reason: "removed", connections: [] },
  { reason: "host changed", connections: [{ ...initial, host: "new.example.org" }] },
  { reason: "user changed", connections: [{ ...initial, username: "other" }] },
  { reason: "port changed", connections: [{ ...initial, port: 2222 }] },
])("rejects a stale tab on a fresh MCP lookup ($reason)", async ({ connections }) => {
  const tab = savedTab(initial);
  tabs.tabs = [tab];
  nextRead = Promise.resolve(connections);
  await manager.openTabMcp(tab);
  render();
  expect(ipc.warning).toHaveBeenCalledOnce();
  expect(manager.pageProps.tabMcp).toBeUndefined();
  expect(manager.canOpenTabMcp(tab)).toBe(false);
});

it("dismisses the MCP dialog when the tab closes or sync changes the target", async () => {
  const tab = savedTab(initial);
  tabs.tabs = [tab];
  await manager.openTabMcp(tab);
  render();
  expect(manager.pageProps.tabMcp).toBeDefined();
  tabs.tabs = [];
  render();
  expect(manager.pageProps.tabMcp).toBeUndefined();
  tabs.tabs = [tab];
  render();
  expect(manager.pageProps.tabMcp).toBeUndefined();
  await manager.openTabMcp(tab);
  render();
  expect(manager.pageProps.tabMcp).toBeDefined();
  stored = { ...initial, port: 2222 };
  applied(false);
  await settle();
  expect(manager.pageProps.tabMcp).toBeUndefined();
});

it("discards a pending tab MCP lookup when the sync profile switches", async () => {
  const tab = savedTab(initial);
  tabs.tabs = [tab];
  let finish!: (connections: SavedConnection[]) => void;
  nextRead = new Promise(resolve => { finish = resolve; });
  const open = manager.openTabMcp(tab);
  applied(true);
  finish([initial]);
  await open;
  await settle();
  expect(manager.pageProps.tabMcp).toBeUndefined();
});

it("opens preferences in the configuration tab and can reset a search even on the same page", async () => {
  showConfiguration.mockClear();
  manager.pageProps.onSectionChange("preferences");
  await settle();
  expect(manager.pageProps.activeSection).toBe("preferences");
  expect(manager.pageProps.preferencesEntry.appearance).toBe(false);
  const first = manager.pageProps.preferencesEntry.revision;
  manager.openPreferences(true);
  await settle();
  expect(showConfiguration).toHaveBeenCalledOnce();
  expect(manager.pageProps.activeSection).toBe("preferences");
  expect(manager.pageProps.preferencesEntry).toEqual({ appearance: true, revision: first + 1 });
  manager.openPreferences(true);
  await settle();
  expect(manager.pageProps.preferencesEntry.revision).toBe(first + 2);
  manager.pageProps.onSectionChange("about");
  await settle();
  expect(manager.pageProps.activeSection).toBe("about");
  manager.openPreferences();
  await settle();
  expect(manager.pageProps.preferencesEntry.appearance).toBe(false);
  expect(ipc.invoke.mock.calls.map(([name]) => name)).not.toContain("open_preferences_window");
});

it("keeps only the selected library ID in the draft and resolves it on explicit save", async () => {
  manager.editWorkspaceConnection(initial, { id: "key-1", passphrase: "demo" });
  await settle();
  expect(values).toMatchObject({ authType: "privateKey", privateKeySource: "library", libraryKeyId: "key-1" });
  expect(values.privateKeyFile).toBeUndefined();
  expect(ipc.invoke).not.toHaveBeenCalledWith("ssh_management_connection_key", expect.anything());
  ipc.invoke.mockResolvedValueOnce("fixture-key");
  await manager.pageProps.onSaveOnly();
  expect(ipc.invoke).toHaveBeenCalledWith("ssh_management_connection_key", { id: "key-1" });
  expect(ipc.invoke).toHaveBeenCalledWith("save_connection", {
    expected: initial,
    request: expect.objectContaining({ authType: "privateKey", privateKey: "fixture-key", privateKeyPassphrase: "demo" }),
  });
});

it("never falls back to a previous file when a library key is unavailable", async () => {
  manager.pageProps.onNewConnection();
  await settle();
  form.setFieldsValue({ authType: "privateKey", privateKeySource: "library", libraryKeyId: "removed",
    privateKeyFile: { content: "other-key" } });
  ipc.invoke.mockRejectedValueOnce("missing");
  await manager.pageProps.onSaveOnly();
  expect(ipc.invoke).not.toHaveBeenCalledWith("save_connection", expect.anything());
  expect(() => toConnectionPayload(values)).toThrow("重新选择");
  form.setFieldsValue({ authType: "password" });
  expect(toConnectionPayload(values)).toMatchObject({ privateKey: "", privateKeyPassphrase: undefined });
});

it.each([{ host: "another.example.org" }, { port: 2222 }, { sshUser: "admin" }])(
  "preserves a retargeted draft instead of attaching a verified key to %j", async (changes) => {
    manager.pageProps.onEditSaved(initial);
    await settle();
    form.setFieldsValue({ ...changes, notes: "unsaved" });
    manager.pageProps.onCloseEditor();
    await settle();
    manager.editWorkspaceConnection(initial, { id: "key-1", passphrase: "demo" });
    await settle();
    expect(manager.pageProps.editorOpen).toBe(false);
    manager.pageProps.onEditSaved(initial);
    await settle();
    expect(values).toMatchObject({ ...changes, notes: "unsaved" });
    expect(values.libraryKeyId).toBeUndefined();
    expect(values.privateKeyPassphrase).not.toBe("demo");
  },
);

it("refuses a verified key if the synced target changed despite a matching local draft", async () => {
  manager.pageProps.onEditSaved(initial);
  await settle();
  form.setFieldsValue({ notes: "unsaved" });
  manager.pageProps.onCloseEditor();
  stored = { ...initial, host: "other.example.org" };
  manager.editWorkspaceConnection(initial, { id: "key-1", passphrase: "demo" });
  await settle();
  expect(manager.pageProps.editorOpen).toBe(false);
  expect(values.libraryKeyId).toBeUndefined();
});

it("saves all selected groups once and keeps the original connection ID", async () => {
  stored = { ...initial, group: "A", extraGroups: [{ group: "B", order: 5 }] };
  manager.pageProps.onEditSaved(stored);
  await settle();
  expect(values.groups).toEqual(["A", "B"]);
  form.setFieldsValue({ groups: [" B ", "", "C", "C", "D"] });
  await manager.pageProps.onSaveOnly();
  expect(ipc.invoke).toHaveBeenCalledWith("save_connection", {
    request: expect.objectContaining({ id: initial.id, groups: ["B", "C", "D", ""] }), expected: stored,
  });
  expect(manager.pageProps.recentConnections).toHaveLength(1);
  expect(ipc.invoke).toHaveBeenCalledWith("save_custom_groups", { groups: ["B", "C", "D"], expected: [] });
});

it("restores the default when clearing a draft without creating a custom group", async () => {
  manager.pageProps.onNewConnection();
  await settle();
  expect(values.groups).toEqual([""]);
  form.setFieldsValue({ groups: [] });
  await manager.pageProps.onSaveOnly();
  expect(ipc.invoke).toHaveBeenCalledWith("save_connection", {
    request: expect.objectContaining({ groups: [""] }), expected: undefined,
  });
  expect(ipc.invoke).not.toHaveBeenCalledWith("list_custom_groups");
});

it("updates synced memberships on an open draft without replacing the user's group changes", async () => {
  manager.pageProps.onEditSaved(stored);
  await settle();
  form.setFieldsValue({ notes: "local draft" });
  stored = { ...stored, group: "A", extraGroups: [{ group: "B", order: 4 }], defaultGroupOrder: 0 };
  applied(false);
  await settle();
  expect(values).toMatchObject({ notes: "local draft", groups: ["A", "B", ""] });
  form.setFieldsValue({ groups: ["A", "C"] });
  stored = { ...stored, group: "renamed" };
  applied(false);
  await settle();
  expect(values.groups).toEqual(["A", "C"]);
  await manager.pageProps.onSaveOnly();
  expect(ipc.invoke).toHaveBeenCalledWith("save_connection", {
    request: expect.objectContaining({ groups: ["A", "C"] }),
    expected: expect.objectContaining({ group: "A", extraGroups: [{ group: "B", order: 4 }] }),
  });
});

it("follows renamed and deleted groups on a hidden new connection draft", async () => {
  manager.pageProps.onNewConnection();
  await settle();
  form.setFieldsValue({ groups: ["A", "B", "C", "D"] });
  manager.pageProps.onCloseEditor();
  await settle();
  ipc.invoke.mockResolvedValueOnce([["", "A", "C"], []]);
  await manager.pageProps.onRenameGroup("B", "C");
  await manager.pageProps.onDeleteGroup("D");
  manager.pageProps.onNewConnection();
  await settle();
  expect(values.groups).toEqual(["A", "C"]);
  manager.pageProps.onCloseEditor();
  await settle();
  await manager.pageProps.onDeleteGroup("A");
  await manager.pageProps.onDeleteGroup("C");
  manager.pageProps.onNewConnection();
  await settle();
  expect(values.groups).toEqual([""]);
});

it("passes the exact source group and drag operation to the desktop", async () => {
  const target = { sourceGroup: "B", group: "C", keepSource: true, above: false, anchorId: "other" };
  await manager.pageProps.onMoveConnection(initial.id, target);
  expect(ipc.invoke).toHaveBeenCalledWith("move_saved_connection", { id: initial.id, target });
});

it("keeps the host-key binding but uses draft credentials for a one-off connection", async () => {
  tabs.connect.mockClear();
  manager.pageProps.onEditSaved(initial);
  await settle();
  form.setFieldsValue({ sshUser: "draft" });
  await manager.pageProps.onConnectFromForm();
  expect(tabs.connect.mock.calls[0][0]).toMatchObject({ hostKeyConnectionId: initial.id, username: "draft" });
  expect(tabs.connect.mock.calls[0][0].id).toBeUndefined();
  manager.pageProps.onEditSaved(initial);
  await settle();
  form.setFieldsValue({ port: initial.port + 1 });
  await manager.pageProps.onConnectFromForm();
  expect(tabs.connect.mock.calls[1][0].hostKeyConnectionId).toBeUndefined();
});

it("refreshes an untouched open form and its save baseline, even when the update timestamp is unchanged", async () => {
  manager.pageProps.onEditSaved(initial);
  await settle();
  expect(values.sshTotpEnabled).toBe(false);
  stored = synced;
  applied(false);
  await settle();
  expect(values).toMatchObject({ sshTotpEnabled: true, sshTotpSeed: synced.totpSecret });
  await manager.pageProps.onSaveOnly();
  expect(ipc.invoke).toHaveBeenCalledWith("save_connection", {
    request: expect.objectContaining({ totpSecret: synced.totpSecret }), expected: synced,
  });
});

it("keeps a real draft and its conflict check on mask close, then reads the current record after Cancel", async () => {
  manager.pageProps.onEditSaved(initial);
  await settle();
  form.setFieldsValue({ notes: "unsaved" });
  stored = synced;
  applied(false);
  await settle();
  expect(values.notes).toBe("unsaved");
  manager.pageProps.onCloseEditor();
  manager.pageProps.onEditSaved(initial);
  await settle();
  expect(values.notes).toBe("unsaved");
  await manager.pageProps.onSaveOnly();
  expect(ipc.confirm).toHaveBeenCalledOnce();
  manager.pageProps.onCancelEditor();
  stored = { ...synced, notes: "latest on disk" };
  manager.pageProps.onEditSaved(initial);
  await settle();
  expect(values).toMatchObject({ notes: stored.notes, sshTotpEnabled: true, sshTotpSeed: synced.totpSecret });
});

it("does not retain an untouched form on mask close or reopen a workspace connection from its session snapshot", async () => {
  manager.pageProps.onEditSaved(initial);
  await settle();
  manager.pageProps.onCloseEditor();
  stored = synced;
  manager.editWorkspaceConnection(initial);
  await settle();
  expect(values.sshTotpSeed).toBe(synced.totpSecret);
  stored = initial;
  applied(false);
  await settle();
  expect(values).toMatchObject({ sshTotpEnabled: false, sshTotpSeed: "" });
});

it("ignores an older list response and a pending editor open cancelled by a profile change", async () => {
  let finish!: (rows: SavedConnection[]) => void;
  nextRead = new Promise((resolve) => { finish = resolve; });
  manager.pageProps.onEditSaved(initial);
  stored = synced;
  applied(false);
  await settle();
  finish([initial]);
  await settle();
  expect(manager.pageProps.savedConnections).toEqual([synced]);
  expect(values.sshTotpEnabled).toBe(true);

  nextRead = new Promise((resolve) => { finish = resolve; });
  manager.pageProps.onEditSaved(synced);
  applied(true);
  finish([synced]);
  await settle();
  expect(manager.pageProps.editorOpen).toBe(false);
});

it("keeps the newest recent order when the pre-sync request finishes last", async () => {
  const other = { ...initial, id: "other" };
  let finish!: (rows: unknown[]) => void;
  let reads = 0;
  ipc.invoke.mockImplementation(async (command) => {
    if (command === "list_saved_connections") return [initial, other];
    if (command !== "list_recent_connection_metadata") return [];
    if (++reads === 1) return new Promise((resolve) => { finish = resolve; });
    return [{ id: other.id, lastConnectedAt: 2 }];
  });
  applied(false);
  applied(false);
  await settle();
  expect(manager.pageProps.recentConnections[0].id).toBe(other.id);
  finish([{ id: initial.id, lastConnectedAt: 1 }]);
  await settle();
  expect(manager.pageProps.recentConnections[0].id).toBe(other.id);
});
