import { localizeMessage, tr } from "../i18n";
import { orderScripts } from "../utils/scriptLibrary";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { App, Form } from "antd";
import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import type { ConnectionManagerPage, ConnectionManagerSection } from "../components/ConnectionManagerPage";
import type { ConnectionDropTarget } from "../components/connection-manager/SavedConnectionGroup";
import type {
  ConnectionForm,
  ConnectionPayload,
  RecentConnectionMeta,
  SaveConnectionRequest,
  SavedConnection,
  ScriptLibraryItem,
  TerminalTab,
} from "../types";
import {
  connectionGroupNames, matchesSavedConnectionForm, normalizeGroupNames,
  sameGroupSelection, toConnectionForm, toConnectionPayload,
} from "../utils/connections";
import { appErrorMessage } from "../utils/errors";
import { connectionTarget } from "../utils/terminalSessions";
import { useConfigSync } from "./useConfigSync";
import { useScopedModal } from "../utils/tabScopedModal";
import { usePanelData } from "./usePanelData";
import type { TerminalTabs } from "./useTerminalTabs";

type ConnectionSubmission = "save" | "save-and-connect" | "connect";
type ConnectionEditorOptions = {
  saved?: SavedConnection;
  target?: string;
  overrides?: Partial<ConnectionForm>;
};
type ConnectionDraft = { values: ConnectionForm; base?: SavedConnection };

// A terminal title can be renamed and a temporary connection can reuse a host
// fingerprint. Only a saved profile for the same endpoint can own MCP IDs.
function tabMcpTarget(tab: TerminalTab, saved: SavedConnection[]) {
  const id = tab.connection ? tab.connection.id : tab.connectionId;
  // A restored tab may still show its previous target until it reconnects.
  if (!id || (tab.connection && connectionTarget(tab.connection) !== tab.target)) return;
  return saved.find(item => item.id === id && connectionTarget(item) === tab.target);
}

function onlyGroupFieldsChanged(base: SavedConnection, current: SavedConnection) {
  const keys = Object.keys({ ...base, ...current }) as (keyof SavedConnection)[];
  return keys.every((key) => ["group", "extraGroups", "defaultGroupOrder", "order", "updatedAt"].includes(key) || base[key] === current[key]);
}

export function useConnectionManager(
  terminalTabs: Pick<TerminalTabs, "connect" | "restoreWorkspace" | "tabs">,
  active: boolean,
  showConfiguration: () => void,
  restoreWorkspaceOnStartup: boolean,
) {
  const { message } = App.useApp();
  const modal = useScopedModal();
  const draftBase = useRef<SavedConnection | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const submittingConnection = useRef(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const editorRevision = useRef(0);
  const activeDraftKey = useRef<string | undefined>(undefined);
  const connectionDrafts = useRef(new Map<string, ConnectionDraft>());
  const [connectionManagerSection, setConnectionManagerSection] = useState<ConnectionManagerSection>("connections");
  const [preferencesEntry, setPreferencesEntry] = useState({ appearance: false, revision: 0 });
  const [syncPrefill, setSyncPrefill] = useState<{ url: string }>();
  const [savedConnections, setSavedConnections] = useState<SavedConnection[]>([]);
  const [mcpSource, setMcpSource] = useState<{ tabId: string; id: string; target: string }>();
  const mcpRequest = useRef(0);
  const mcpTab = mcpSource && terminalTabs.tabs.find(tab => tab.id === mcpSource.tabId);
  const mcpConnection = mcpTab && tabMcpTarget(mcpTab, savedConnections);
  const tabMcp = mcpSource && mcpConnection?.id === mcpSource.id && mcpTab?.target === mcpSource.target
    ? mcpConnection
    : undefined;
  useEffect(() => {
    if (mcpSource && !tabMcp) setMcpSource(undefined);
  }, [mcpSource, tabMcp]);
  const latestConnectionRead = useRef<Promise<SavedConnection[]> | null>(null);
  const readScripts = useCallback(() => invoke<ScriptLibraryItem[]>("list_script_library"), []);
  const scriptLibrary = usePanelData("script-library", readScripts, { auto: false });
  const { refresh: loadScripts } = scriptLibrary;
  const [scriptsSaving, setScriptsSaving] = useState(false);
  const [recentConnectionMeta, setRecentConnectionMeta] = useState<RecentConnectionMeta[]>([]);
  const recentRead = useRef(0);
  const recentConnections = useMemo(() => {
    const lastConnected = new Map(recentConnectionMeta.map(({ id, lastConnectedAt }) => [id, lastConnectedAt]));
    return [...savedConnections]
      .sort((left, right) =>
        (lastConnected.get(right.id) ?? 0) - (lastConnected.get(left.id) ?? 0) ||
        right.updatedAt - left.updatedAt,
      )
      .slice(0, 6);
  }, [recentConnectionMeta, savedConnections]);
  const [editingConnectionId, setEditingConnectionId] = useState<string | null>(null);
  const editingConnection = savedConnections.find((connection) => connection.id === editingConnectionId) ?? null;
  const [customGroupsRefreshKey, setCustomGroupsRefreshKey] = useState(0);
  const [form] = Form.useForm<ConnectionForm>();
  const authType = Form.useWatch("authType", form) ?? "password";

  useEffect(() => {
    const base = draftBase.current;
    if (!editorOpen || submittingConnection.current || !base || base.id !== editingConnectionId || base === editingConnection) return;
    const values = form.getFieldsValue(true);
    if (matchesSavedConnectionForm(values, base)) {
      if (!editingConnection) {
        hideConnectionEditor();
        return;
      }
      if (!matchesSavedConnectionForm(values, editingConnection)) {
        form.setFieldsValue(toConnectionForm(editingConnection));
      }
      draftBase.current = editingConnection;
    } else if (editingConnection && onlyGroupFieldsChanged(base, editingConnection)) {
      const previous = connectionGroupNames(base);
      const groups = connectionGroupNames(editingConnection);
      if (sameGroupSelection(previous, groups)) {
        draftBase.current = editingConnection;
      } else if (sameGroupSelection(values.groups, previous)) {
        form.setFieldValue("groups", groups);
        draftBase.current = editingConnection;
      }
    }
  }, [editingConnection, editingConnectionId, editorOpen, saving, form]);

  useEffect(() => {
    let disposed = false;
    async function initialize() {
      const connections = await loadSavedConnections();
      if (disposed) return;
      terminalTabs.restoreWorkspace(connections, restoreWorkspaceOnStartup);
      await Promise.all([loadRecentConnectionMeta(), loadScripts()]);

    }
    void initialize().catch((error) => {
      if (!disposed) message.error(appErrorMessage(error));
    });
    return () => {
      disposed = true;
    };
  }, []);

  function openConnectionManager() {
    setConnectionManagerSection("connections");
    showConfiguration();
    return refreshConnections();
  }

  function openSyncSettings() {
    setConnectionManagerSection("sync");
    showConfiguration();
    refreshConnections();
  }

  function openStoreSync(url: string) {
    if (sync.status) {
      message.info(tr("已登录同步账号。切换服务器前，请先在配置同步中退出当前账号。"));
    } else {
      setSyncPrefill({ url });
    }
    openSyncSettings();
  }

  function openScriptManager() {
    setConnectionManagerSection("scripts");
    showConfiguration();
    void loadScripts();
  }

  const loadSavedConnections = useCallback((source = invoke<SavedConnection[]>("list_saved_connections")) => {
    const read: Promise<SavedConnection[]> = source.then((connections) => {
      // An editor waiting on an older read also needs the newest list.
      const latest = latestConnectionRead.current;
      if (latest && latest !== read) return latest;
      setSavedConnections(connections);
      return connections;
    });
    latestConnectionRead.current = read;
    return read;
  }, []);

  const importSavedConnection = useCallback(async (path: string) => {
    const connection = await invoke<SavedConnection>("import_saved_connection", { path });
    await loadSavedConnections();
    return connection;
  }, [loadSavedConnections]);

  async function openTabMcp(tab: TerminalTab) {
    const request = ++mcpRequest.current;
    try {
      const saved = await loadSavedConnections();
      if (request !== mcpRequest.current) return;
      const connection = tabMcpTarget(tab, saved);
      if (!connection) {
        message.warning(tr("连接已删除或目标已变更，请在连接管理中核对。"));
        return;
      }
      setMcpSource({ tabId: tab.id, id: connection.id, target: tab.target });
    } catch (error) {
      if (request === mcpRequest.current) message.error(appErrorMessage(error));
    }
  }

  async function loadRecentConnectionMeta() {
    const request = ++recentRead.current;
    const metadata = await invoke<RecentConnectionMeta[]>("list_recent_connection_metadata");
    if (recentRead.current === request) setRecentConnectionMeta(metadata);
  }

  function refreshConnections() {
    void loadRecentConnectionMeta().catch((error) => message.error(appErrorMessage(error)));
    return loadSavedConnections().catch((error) => {
      message.error(appErrorMessage(error));
      return undefined;
    });
  }

  async function saveScripts(nextScripts: ScriptLibraryItem[]) {
    const sorted = orderScripts(nextScripts);
    setScriptsSaving(true);
    try {
      await invoke("save_script_library", { scripts: sorted, expected: scriptLibrary.data });
      await loadScripts();
    } catch (error) {
      await loadScripts();
      throw error;
    } finally {
      setScriptsSaving(false);
    }
  }

  const sync = useConfigSync((profileChanged) => {
    if (profileChanged) {
      mcpRequest.current += 1;
      setMcpSource(undefined);
      connectionDrafts.current.clear();
      draftBase.current = undefined;
      editorRevision.current += 1;
      activeDraftKey.current = undefined;
      setEditingConnectionId(null);
      setEditorOpen(false);
      form.resetFields();
    }
    setCustomGroupsRefreshKey((k) => k + 1);
    void Promise.all([loadSavedConnections(), loadRecentConnectionMeta(), loadScripts()])
      .catch((error) => message.error(appErrorMessage(error)));
  });

  async function validateConnectionForm() {
    try {
      return await form.validateFields();
    } catch {
      const firstInvalidField = form.getFieldsError().find(({ errors }) => errors.length > 0);
      if (firstInvalidField) form.scrollToField(firstInvalidField.name, { focus: true });
      return undefined;
    }
  }

  async function submitConnection(action: ConnectionSubmission) {
    if (submittingConnection.current) return;
    const revision = editorRevision.current;
    const expected = editingConnectionId ? draftBase.current : undefined;
    submittingConnection.current = true;
    setSaving(true);
    try {
      const values = await validateConnectionForm();
      if (!values) return;
      const libraryKey = values.authType === "privateKey" && values.privateKeySource === "library" && values.libraryKeyId
        ? await invoke<string>("ssh_management_connection_key", { id: values.libraryKeyId })
        : undefined;
      if (revision !== editorRevision.current) return;
      const payload = toConnectionPayload(values, libraryKey);
      if (action === "connect") {
        hideConnectionEditor();
        // Keep the edited credentials, but check the saved host's pin when the endpoint is unchanged.
        if (expected && expected.host.toLowerCase() === payload.host.toLowerCase() && expected.port === payload.port) {
          payload.hostKeyConnectionId = expected.id;
        }
        void terminalTabs.connect(payload);
        return;
      }

      const connection = await saveConnection(values, payload, expected);
      hideConnectionEditor();
      message.success(editingConnectionId ? tr("连接已更新") : tr("连接已保存"));
      refreshConnections();
      if (action === "save-and-connect") connectToSaved(connection);
    } catch (error) {
      message.error(appErrorMessage(error));
    } finally {
      submittingConnection.current = false;
      setSaving(false);
    }
  }

  async function saveConnection(values: ConnectionForm, payload: ConnectionPayload, expected?: SavedConnection) {
    const groups = normalizeGroupNames(values.groups);
    const request: SaveConnectionRequest = {
      ...payload,
      id: editingConnectionId ?? undefined,
      groups,
      notes: values.notes || "",
    };

    let savedConnection: SavedConnection;
    try {
      savedConnection = await invoke<SavedConnection>("save_connection", { request, expected });
    } catch (error) {
      if (String(error) !== "连接草稿版本已过期") throw error;
      const copy = await modal.confirm({
        title: tr("此连接已在其他位置修改或删除"),
        content: tr("可以将当前草稿保存为另一条连接。"),
        okText: tr("另存为新连接"), cancelText: tr("继续编辑"),
      });
      if (!copy) throw new Error(tr("已保留编辑草稿"));
      savedConnection = await invoke<SavedConnection>("save_connection", { request: { ...request, id: undefined } });
    }
    if (expected && (expected.host !== savedConnection.host || expected.port !== savedConnection.port ||
      expected.username !== savedConnection.username)) setCustomGroupsRefreshKey((key) => key + 1);
    setSavedConnections((connections) =>
      connections.some((connection) => connection.id === savedConnection.id)
        ? connections.map((connection) => connection.id === savedConnection.id ? savedConnection : connection)
        : [...connections, savedConnection],
    );
    // Keep newly named groups available even after their last connection moves out.
    const namedGroups = groups.filter(Boolean);
    if (namedGroups.length) {
      try {
        const existing = await invoke<string[]>("list_custom_groups");
        const added = namedGroups.filter((name) => !existing.includes(name));
        if (added.length) {
          await invoke("save_custom_groups", { groups: [...existing, ...added], expected: existing });
          setCustomGroupsRefreshKey((k) => k + 1);
        }
      } catch {
        // The saved connection already makes the group available.
      }
    }
    return savedConnection;
  }

  function connectToSaved(connection: SavedConnection) {
    void terminalTabs
      .connect(connection)
      .then((connected) => {
        if (connected) return markRecentConnection(connection.id);
      })
      .catch((error) => message.error(appErrorMessage(error)));
  }

  function rememberConnectionDraft() {
    const key = activeDraftKey.current;
    if (key === undefined) return;
    const values = form.getFieldsValue(true);
    const base = draftBase.current;
    if (base && matchesSavedConnectionForm(values, base)) {
      connectionDrafts.current.delete(key);
    } else {
      connectionDrafts.current.set(key, { values: structuredClone(values), base });
    }
  }

  function openConnectionEditor(
    values?: Partial<ConnectionForm>,
    { saved, target, overrides }: ConnectionEditorOptions = {},
  ) {
    if (submittingConnection.current) return;
    rememberConnectionDraft();
    const key = saved ? `saved:${saved.id}` : target ? `target:${target}` : "new";
    const draft = connectionDrafts.current.get(key);
    const savedFields = saved && toConnectionForm(saved);
    const fields = draft?.values ?? savedFields ?? values;
    // A synced edit or a retained draft can point the same ID at another account.
    // Never put a verified key or its passphrase into that editor.
    if (overrides && [savedFields, fields].some((candidate) => candidate && (
      candidate.host !== values?.host || candidate.port !== values?.port || candidate.sshUser !== values?.sshUser
    ))) {
      message.info(tr("连接或草稿的主机、端口或账号已变化。请核对目标后手动选择密钥。"));
      return;
    }
    draftBase.current = draft?.base ?? saved;
    activeDraftKey.current = key;
    editorRevision.current += 1;
    form.resetFields();
    if (fields || overrides) form.setFieldsValue({ ...fields, ...overrides });
    setEditingConnectionId(saved?.id ?? null);
    setEditorOpen(true);
  }

  function hideConnectionEditor(keepDraft = false) {
    if (keepDraft) {
      rememberConnectionDraft();
    } else if (activeDraftKey.current !== undefined) {
      connectionDrafts.current.delete(activeDraftKey.current);
    }
    draftBase.current = undefined;
    activeDraftKey.current = undefined;
    editorRevision.current += 1;
    setEditorOpen(false);
  }

  function openNewConnectionPage() {
    openConnectionManager();
    openConnectionEditor();
  }

  async function openStoredConnection(
    id: string,
    read: Promise<SavedConnection[] | undefined>,
    options?: ConnectionEditorOptions,
    fallback?: Partial<ConnectionForm>,
  ) {
    const revision = ++editorRevision.current;
    const connections = await read;
    if (!connections || revision !== editorRevision.current || submittingConnection.current) return;
    const saved = connections.find((item) => item.id === id);
    if (!saved && !fallback) {
      message.info(tr("这条连接已被删除"));
      return;
    }
    openConnectionEditor(fallback, { ...options, saved });
  }

  function editSavedConnection(connection: SavedConnection) {
    if (!submittingConnection.current) void openStoredConnection(connection.id, refreshConnections());
  }

  function editWorkspaceConnection(
    connection: ConnectionPayload,
    key?: { id: string; passphrase: string },
  ) {
    if (submittingConnection.current) return;
    const read = openConnectionManager();
    const values = toConnectionForm(connection);
    const options: ConnectionEditorOptions = {
      target: `${connection.username}@${connection.host}:${connection.port}`,
      overrides: key ? {
        authType: "privateKey",
        sshSecret: "",
        privateKeySource: "library",
        libraryKeyId: key.id,
        privateKeyFile: undefined,
        pastedPrivateKey: "",
        privateKeyPassphrase: key.passphrase,
      } : undefined,
    };
    if (connection.id) void openStoredConnection(connection.id, read, options, values);
    else openConnectionEditor(values, options);
  }

  function reopenConnectionForm(target: string) {
    const parts = /^(.*)@(.+):(\d+)$/.exec(target);
    openConnectionEditor(
      parts ? { sshUser: parts[1], host: parts[2], port: Number(parts[3]) } : undefined,
      { target },
    );
    openConnectionManager();
  }

  async function deleteSavedConnection(id: string) {
    await invoke("delete_saved_connection", { id });
    setCustomGroupsRefreshKey((key) => key + 1);
    const draftKey = `saved:${id}`;
    connectionDrafts.current.delete(draftKey);
    if (activeDraftKey.current === draftKey) hideConnectionEditor();
    await loadSavedConnections();
    await loadRecentConnectionMeta();
    message.success(tr("已删除"));
  }

  async function selectPrivateKeyFile() {
    const revision = editorRevision.current;
    const selected = await open({
      multiple: false,
      directory: false,
      title: tr("选择 SSH 私钥文件"),
    });
    if (typeof selected !== "string") {
      return;
    }

    const privateKey = await invoke<string>("read_private_key_file", {
      path: selected,
    });
    if (revision !== editorRevision.current) return;
    form.setFieldValue("privateKeyFile", { path: selected, content: privateKey });
    message.success(tr("已读取私钥内容"));
  }

  async function exportConnectionFile(id: string) {
    try {
      const path = await save({
        title: tr("导出连接文件"),
        defaultPath: `${id}.json`,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (!path) return;
      await invoke("export_saved_connection", { id, path });
      message.success(tr("连接文件已导出"));
    } catch (error) {
      message.error(appErrorMessage(error));
    }
  }

  function updateDraftGroups(oldName: string, newName?: string, renamed: SavedConnection[] = []) {
    const replace = (names: string[]) => normalizeGroupNames(
      names.flatMap((name) => name === oldName ? newName ?? [] : name),
    );
    for (const draft of connectionDrafts.current.values()) {
      draft.values.groups = replace(draft.values.groups);
      const base = draft.base;
      const current = base && renamed.find((item) => item.id === base.id);
      if (base && current && onlyGroupFieldsChanged(base, current) &&
          sameGroupSelection(replace(connectionGroupNames(base)), connectionGroupNames(current))) {
        draft.base = current;
      }
    }
  }

  async function deleteCustomGroup(groupName: string) {
    try {
      await invoke("delete_custom_group", { group: groupName });
      updateDraftGroups(groupName);
      setCustomGroupsRefreshKey((k) => k + 1);
      return true;
    } catch (e) {
      message.error(localizeMessage(String(e)));
      return false;
    }
  }

  async function renameConnectionGroup(oldName: string, newName: string) {
    const renamed = invoke<[string[], SavedConnection[]]>("rename_connection_group", {
      oldName,
      newName,
    });
    await loadSavedConnections(renamed.then(([, connections]) => connections));
    const [groups, connections] = await renamed;
    updateDraftGroups(oldName, newName, connections);
    setCustomGroupsRefreshKey((k) => k + 1);
    return groups;
  }

  async function moveSavedConnection(id: string, target: ConnectionDropTarget) {
    await loadSavedConnections(invoke<SavedConnection[]>("move_saved_connection", { id, target }));
  }

  async function markRecentConnection(id: string) {
    await invoke("mark_recent_connection", { id });
    await loadRecentConnectionMeta();
  }

  function selectSection(section: ConnectionManagerSection, appearance = false) {
    if (section === "preferences") {
      // A shortcut can target the current category while a search is still open.
      setPreferencesEntry(previous => ({ appearance, revision: previous.revision + 1 }));
    }
    setConnectionManagerSection(section);
  }

  function openPreferences(appearance = false) {
    selectSection("preferences", appearance);
    showConfiguration();
  }

  const pageProps: Omit<ComponentProps<typeof ConnectionManagerPage>, "updater" | "preferences"> = {
    active,
    activeSection: connectionManagerSection,
    tabMcp: tabMcp && { connection: tabMcp, onClose: () => setMcpSource(undefined) },
    syncPrefill,
    onSyncPrefilled: () => setSyncPrefill(undefined),
    preferencesEntry,
    onSectionChange: selectSection,
    refreshKey: customGroupsRefreshKey,
    form,
    savedConnections,
    recentConnections,
    saving,
    scriptLibraryState: scriptLibrary,
    scriptsSaving,
    authType,
    editingConnection: editingConnection ?? draftBase.current ?? null,
    editorOpen,
    onImportConnection: importSavedConnection,
    onConnectSaved: connectToSaved,
    onEditSaved: editSavedConnection,
    onDeleteSaved: deleteSavedConnection,
    onExportConnectionFile: exportConnectionFile,
    onSelectPrivateKey: selectPrivateKeyFile,
    onNewConnection: () => openConnectionEditor(),
    onCloseEditor: () => {
      if (!submittingConnection.current) hideConnectionEditor(true);
    },
    onCancelEditor: () => {
      if (!submittingConnection.current) hideConnectionEditor();
    },
    onSaveAndConnect: () => submitConnection("save-and-connect"),
    onSaveOnly: () => submitConnection("save"),
    onConnectFromForm: () => submitConnection("connect"),
    onMoveConnection: moveSavedConnection,
    onDeleteGroup: deleteCustomGroup,
    onRenameGroup: renameConnectionGroup,
    onSaveScripts: saveScripts,
    sync,
  };
  return {
    pageProps,
    canOpenTabMcp: (tab: TerminalTab) => !!tabMcpTarget(tab, savedConnections),
    openTabMcp,
    openPreferences,
    openConnectionManager,
    openNewConnectionPage,
    openSyncSettings,
    openStoreSync,
    openScriptManager,
    scriptLibrary,
    editWorkspaceConnection,
    reopenConnectionForm,
  };
}
