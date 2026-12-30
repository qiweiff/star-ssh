import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Alert, App as AntApp, Button, Drawer, Empty, Form, type FormInstance, Input, Popover, Select, Space, Tooltip, Typography } from "antd";
import { FileDown, Fingerprint, Folder, FolderTree, History, List, Plus, Search } from "lucide-react";
import type { ConnectionForm, SavedConnection, ScriptLibraryItem } from "../types";
import type { PanelDataStatus } from "../hooks/usePanelData";
import { ScriptLibraryPanel } from "./ScriptLibraryPanel";
import { KeyLibraryPanel } from "./ssh-keys/KeyLibraryPanel";
import { McpSettingsPanel } from "./McpSettingsPanel";
import { SavedConnectionMcpModal } from "./SavedConnectionMcpModal";
import { useAiConnectionIds } from "../hooks/useAiConnectionIds";
import { useMouseDrag } from "../hooks/useMouseDrag";
import type { ConfigSync } from "../hooks/useConfigSync";
import type { AppUpdate } from "../hooks/useAppUpdate";
import { SyncSecurityDialog, SyncSettingsPanel } from "./SyncSettingsPanel";
import {
  buildConnectionGroups, connectionGroupLabel, connectionGroupNames, DEFAULT_GROUP_LABEL,
  formatConnectionTarget, initialConnectionFormValues,
} from "../utils/connections";
import { elementFromDropPoint, mouseDropTarget, reorderIds } from "../utils/dragDrop";
import { ScopedModal, useScopedModal, WorkspaceContainerProvider } from "../utils/tabScopedModal";
import styles from "./ConnectionManagerPage.module.css";

import { AboutPanel } from "./connection-manager/AboutPanel";
import { SettingsPage, SettingsSidebar, type ConnectionManagerSection } from "./connection-manager/SettingsLayout";
import { AdvancedConnectionOptions, ConnectionFields } from "./connection-manager/ConnectionFormFields";
import { PreferencesPanel, type PreferencesPanelProps } from "./connection-manager/PreferencesPanel";
import { RecentConnections } from "./connection-manager/RecentConnections";
import { useConnectionFingerprints } from "./connection-manager/ConnectionFingerprints";
import { needsReview } from "../utils/connectionFingerprints";
import { SavedConnectionRow, SavedGroupPanel, type ConnectionDropTarget, type GroupDropTarget } from "./connection-manager/SavedConnectionGroup";

type ConnectionManagerPageProps = {
  updater: AppUpdate;
  active: boolean;
  activeSection: ConnectionManagerSection;
  preferences: PreferencesPanelProps;
  onSectionChange: (section: ConnectionManagerSection) => void;
  refreshKey: number;
  form: FormInstance<ConnectionForm>;
  savedConnections: SavedConnection[];
  recentConnections: readonly SavedConnection[];
  editingConnection: SavedConnection | null;
  editorOpen: boolean;
  saving: boolean;
  scriptLibraryState: PanelDataStatus<ScriptLibraryItem[]>;
  scriptsSaving: boolean;
  authType: ConnectionForm["authType"];
  onImportConnection: (path: string) => Promise<SavedConnection>;
  onConnectSaved: (connection: SavedConnection) => void;
  onEditSaved: (connection: SavedConnection) => void;
  onDeleteSaved: (id: string) => void;
  onExportConnectionFile: (id: string) => void;
  onSelectPrivateKey: () => void;
  onNewConnection: () => void;
  onCloseEditor: () => void;
  onCancelEditor: () => void;
  onSaveAndConnect: () => void;
  onSaveOnly: () => void;
  onConnectFromForm: () => void;
  onMoveConnection: (id: string, target: ConnectionDropTarget) => Promise<void>;
  onDeleteGroup: (groupName: string) => void;
  onRenameGroup: (oldName: string, newName: string) => Promise<string[]>;
  onSaveScripts: (scripts: ScriptLibraryItem[]) => void | Promise<void>;
  sync: ConfigSync;
  syncPrefill?: { url: string };
  onSyncPrefilled?: () => void;
};

export type { ConnectionManagerSection } from "./connection-manager/SettingsLayout";

function classNames(...names: Array<string | false>) {
  return names.filter(Boolean).join(" ");
}

export function ConnectionManagerPage({
  updater,
  active,
  activeSection,
  preferences,
  onSectionChange,
  refreshKey,
  form,
  savedConnections,
  recentConnections,
  editingConnection,
  editorOpen,
  saving,
  scriptLibraryState,
  scriptsSaving,
  authType,
  onImportConnection,
  onConnectSaved,
  onEditSaved,
  onDeleteSaved,
  onExportConnectionFile,
  onSelectPrivateKey,
  onNewConnection,
  onCloseEditor,
  onCancelEditor,
  onSaveAndConnect,
  onSaveOnly,
  onConnectFromForm,
  onMoveConnection,
  onDeleteGroup,
  onRenameGroup,
  onSaveScripts,
  sync,
  syncPrefill,
  onSyncPrefilled,
}: ConnectionManagerPageProps) {
  const { message } = AntApp.useApp();
  const modal = useScopedModal();
  const pageRef = useRef<HTMLElement>(null);
  const modalLayer = useRef<HTMLDivElement>(null);
  const getModalLayer = useCallback(() => modalLayer.current, []);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set([""]));
  const [customGroups, setCustomGroups] = useState<string[]>([""]);
  const [groupIds, setGroupIds] = useState<Record<string, string>>({});
  const [connectionQuery, setConnectionQuery] = useState("");
  const [grouped, setGrouped] = useState(false);
  const [filterGroup, setFilterGroup] = useState<string>();
  const [pendingOnly, setPendingOnly] = useState(false);
  const [showRecent, setShowRecent] = useState(false);
  // Toolbar shortcuts can switch sections while the dialog is displaying recovery codes.
  const account = sync.status ? JSON.stringify([sync.status.server, sync.status.username]) : undefined;
  const [securityFor, setSecurityFor] = useState<string>();
  useEffect(() => setSecurityFor(undefined), [account]);
  const fingerprints = useConnectionFingerprints(active && activeSection === "connections", sync, savedConnections);
  const { records } = fingerprints;
  const [importDropFeedback, setImportDropFeedback] = useState<"ready" | "unsupported" | null>(null);
  const connectionIds = useAiConnectionIds(active, refreshKey);
  const mcpGroups = useMemo(
    () => new Set(connectionIds.items.flatMap((item) => item.group === undefined ? [] : [item.group])),
    [connectionIds.items],
  );
  const [mcpConnectionId, setMcpConnectionId] = useState<string | null>(null);
  const [mcpGroup, setMcpGroup] = useState<{ name: string; id?: string } | null>(null);
  const mcpConnection = savedConnections.find((connection) => connection.id === mcpConnectionId);

  useEffect(() => {
    if (!active) return;
    let disposed = false;
    void invoke<{ groups: string[]; ids: Record<string, string> }>("connection_group_catalog")
      .then(({ groups, ids }) => {
        if (disposed) return;
        setCustomGroups(groups);
        setGroupIds(ids);
        setMcpGroup((current) => {
          if (!current) return null;
          if (!current.id) return { name: current.name, id: ids[current.name] };
          const name = Object.keys(ids).find((group) => ids[group] === current.id);
          return name ? { name, id: current.id } : null;
        });
      })
      .catch((error) => { if (!disposed) message.error(String(error)); });
    return () => { disposed = true; };
  }, [active, message, refreshKey]);

  useEffect(() => {
    setImportDropFeedback(null);
    if (!active || activeSection !== "connections" || editorOpen) {
      return;
    }

    let disposed = false;
    let unlisten: (() => void) | undefined;
    let dragFeedback: typeof importDropFeedback = null;

    function clearDragFeedback() {
      dragFeedback = null;
      setImportDropFeedback(null);
    }

    async function importFiles(paths: string[]) {
      for (const path of paths) {
        try {
          const connection = await onImportConnection(path);
          const names = connectionGroupNames(connection);
          setExpandedGroups((groups) => new Set([...groups, ...names]));
          const shared = names.filter((name) => mcpGroups.has(name));
          if (shared.length) {
            message.warning(`已导入「${connection.name}」，已授权的 AI 可通过「${shared.map(connectionGroupLabel).join("」、「")}」的分组 ID 访问此连接。`);
          } else {
            message.success(`已导入连接：${connection.name}`);
          }
        } catch (error) {
          const fileName = path.split(/[/\\]/).pop();
          message.error(`无法导入 ${fileName}：${error}`);
        }
      }
    }

    void getCurrentWindow().onDragDropEvent(({ payload }) => {
      if (disposed) {
        return;
      }
      if (payload.type === "leave") {
        clearDragFeedback();
        return;
      }
      const target = elementFromDropPoint(payload.position.x, payload.position.y);
      const insidePage = Boolean(target && pageRef.current?.contains(target));
      if (payload.type === "drop") {
        clearDragFeedback();
        if (insidePage) void importFiles(payload.paths);
        return;
      }
      if (payload.type === "enter") {
        dragFeedback = payload.paths.some((path) => /\.json$/i.test(path))
          ? "ready"
          : payload.paths.length > 0 ? "unsupported" : null;
      }
      setImportDropFeedback(insidePage ? dragFeedback : null);
    }).then((unsubscribe) => {
      if (disposed) {
        unsubscribe();
        return;
      }
      unlisten = unsubscribe;
    });

    window.addEventListener("blur", clearDragFeedback);
    document.addEventListener("visibilitychange", clearDragFeedback);

    return () => {
      disposed = true;
      window.removeEventListener("blur", clearDragFeedback);
      document.removeEventListener("visibilitychange", clearDragFeedback);
      unlisten?.();
    };
  }, [active, activeSection, editorOpen, message, onImportConnection, mcpGroups]);

  const [groupDialog, setGroupDialog] = useState<{ originalName?: string } | null>(null);
  const [newGroupName, setNewGroupName] = useState("");
  const [groupSaving, setGroupSaving] = useState(false);
  const [groupError, setGroupError] = useState("");

  const groupListRef = useRef<HTMLDivElement>(null);
  const [dragSaving, setDragSaving] = useState(false);

  const allGroups = useMemo(
    () => buildConnectionGroups(savedConnections, customGroups),
    [savedConnections, customGroups],
  );
  const groupNames = useMemo(
    () => allGroups.map((group) => group.name),
    [allGroups],
  );
  const selectedGroup = filterGroup !== undefined && groupNames.includes(filterGroup) ? filterGroup : undefined;
  const reviewing = pendingOnly && fingerprints.pendingCount > 0;
  const filtered = !!connectionQuery.trim() || reviewing || selectedGroup !== undefined;
  useEffect(() => {
    if (!active || activeSection !== "connections") setShowRecent(false);
  }, [active, activeSection]);
  useEffect(() => {
    if (!fingerprints.pendingCount && records.size) setPendingOnly(false);
  }, [fingerprints.pendingCount, records]);
  const visibleConnections = useMemo(() => {
    const query = connectionQuery.trim().toLowerCase();
    const source = allGroups.find((group) => group.name === selectedGroup)?.connections ?? savedConnections;
    return source.filter((connection) => {
      const record = records.get(connection.id);
      if (reviewing && (!record || !needsReview(record))) return false;
      return !query || [connection.name, connection.host, connection.username, connection.notes,
        ...connectionGroupNames(connection).map(connectionGroupLabel)]
        .some((value) => value?.toLowerCase().includes(query));
    });
  }, [allGroups, savedConnections, connectionQuery, selectedGroup, reviewing, records]);

  const canDrag = active && activeSection === "connections" && grouped
    && !editorOpen && !saving && !groupDialog && !dragSaving;

  async function saveDrag(change: () => Promise<void>) {
    setDragSaving(true);
    try {
      await change();
    } catch (error) {
      message.error(String(error));
    } finally {
      setDragSaving(false);
    }
  }

  const connectionDrag = useMouseDrag<{ id: string; group: string }, ConnectionDropTarget>(({ id }, target) => {
    void saveDrag(async () => {
      if (target.sourceGroup !== target.group) {
        const connection = savedConnections.find((item) => item.id === id);
        if (!connection) return;
        const names = connectionGroupNames(connection);
        if (names.includes(target.group)) {
          message.info("此连接已在目标分组中");
          return;
        }
        if (mcpGroups.has(target.group)) {
          const confirmed = await modal.confirm({
            getContainer: () => getModalLayer() ?? document.body,
            title: `加入分组「${connectionGroupLabel(target.group)}」？`,
            content: `已授权的 AI 可通过该分组的 MCP 连接 ID 访问「${connection.name}」。`,
            okText: "加入分组", cancelText: "取消",
          });
          if (!confirmed) return;
        }
      }
      await onMoveConnection(id, target);
      setExpandedGroups((groups) => new Set(groups).add(target.group));
    });
  }, canDrag);
  const groupDrag = useMouseDrag<string, GroupDropTarget>((name, target) => {
    const order = reorderIds(allGroups.map((group) => group.name), name, target.name, target.above);
    if (!order) return;
    void saveDrag(async () => {
      await invoke("save_custom_groups", { groups: order, expected: customGroups });
      setCustomGroups(order);
    });
  }, canDrag);

  function handleGroupDragMouseDown(event: React.MouseEvent<HTMLElement>, name: string) {
    if (!canDrag || event.button !== 0) return;
    event.preventDefault();
    groupDrag.start(event, name, (point) => {
      const hit = mouseDropTarget(groupListRef.current, "[data-group-name], [data-saved-group]", point);
      if (!hit) return;
      const { groupName, savedGroup } = hit.element.dataset;
      const targetName = groupName ?? savedGroup;
      if (targetName !== undefined && targetName !== name) {
        return { name: targetName, above: groupName !== undefined && hit.above };
      }
    });
  }

  function handleDragMouseDown(event: React.MouseEvent<HTMLElement>, id: string, group: string) {
    if (!canDrag || event.button !== 0) return;
    event.preventDefault();
    connectionDrag.start(event, { id, group }, (point) => {
      const hit = mouseDropTarget(groupListRef.current, "[data-conn-id], [data-group-name]", point);
      if (!hit) return;
      const anchorId = hit.element.dataset.connId;
      const groupName = hit.element.closest<HTMLElement>("[data-saved-group]")?.dataset.savedGroup;
      if (groupName === undefined || anchorId === id || (!anchorId && groupName === group)) return;
      return { sourceGroup: group, keepSource: Boolean(point.ctrlKey), group: groupName, anchorId, above: hit.above };
    }, groupListRef.current ?? undefined);
  }

  function openGroupModal(originalName?: string) {
    setNewGroupName(originalName ?? "");
    setGroupError("");
    setGroupDialog({ originalName });
  }

  async function confirmGroupName() {
    const name = newGroupName.trim();
    const originalName = groupDialog?.originalName;
    if (!groupDialog || groupSaving || !name || name === originalName) return;
    if (name === DEFAULT_GROUP_LABEL || groupNames.includes(name)) {
      setGroupError("该分组名称已存在");
      return;
    }

    setGroupSaving(true);
    setGroupError("");
    try {
      if (originalName !== undefined) {
        setCustomGroups(await onRenameGroup(originalName, name));
        setMcpGroup((current) => current?.name === originalName ? { ...current, name } : current);
        void connectionIds.refresh();
        setExpandedGroups((prev) => {
          const next = new Set(prev);
          if (next.delete(originalName)) next.add(name);
          return next;
        });
      } else {
        const next = [...customGroups, name];
        await invoke("save_custom_groups", { groups: next, expected: customGroups });
        setCustomGroups(next);
        setExpandedGroups((prev) => new Set(prev).add(name));
      }
      setGroupDialog(null);
    } catch (error) {
      setGroupError(String(error));
    } finally {
      setGroupSaving(false);
    }
  }

  function renderConnection(connection: SavedConnection, groupName?: string) {
    const { source, target } = connectionDrag.drag ?? {};
    return (
      <SavedConnectionRow
        key={connection.id}
        connection={connection}
        fingerprint={fingerprints.review(connection)}
        groupName={groupName}
        dragId={source?.group === groupName ? source?.id : undefined}
        dropTarget={target?.group === groupName ? target : undefined}
        onConnect={() => onConnectSaved(connection)}
        onEdit={() => onEditSaved(connection)}
        onManageMcp={() => setMcpConnectionId(connection.id)}
        onDelete={() => onDeleteSaved(connection.id)}
        onExport={() => onExportConnectionFile(connection.id)}
        onDragMouseDown={handleDragMouseDown}
      />
    );
  }

  function toggleGroup(name: string) {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      next.has(name) ? next.delete(name) : next.add(name);
      return next;
    });
  }

  return (
    <WorkspaceContainerProvider value={getModalLayer}>
      <section className="connection-manager" aria-label="配置中心" ref={pageRef}>
        <SettingsSidebar current={activeSection} onChange={onSectionChange} newVersion={updater.newVersion} />
        <div className="connection-manager-content">
          {activeSection === "connections" ? (
            <SettingsPage
              section="connections"
              subtitle={`${savedConnections.length} 个连接 · ${groupNames.length} 个分组`}
              help="点击指纹状态可核对服务器身份。进入分组管理可拖动排序或移动连接，按住 Ctrl 拖动可加入另一组。拖入 StarSSH 的 JSON 文件可导入连接。"
              bodyClassName="connection-manager-connections"
              actions={
                <Space>
                  <Button
                    icon={grouped ? <List size={15} /> : <FolderTree size={15} />}
                    onClick={() => { setGrouped(!grouped); setShowRecent(false); }}
                    disabled={dragSaving}
                  >
                    {grouped ? "返回列表" : "分组管理"}
                  </Button>
                  {grouped && (
                    <Button icon={<Plus size={14} />} disabled={dragSaving} onClick={() => openGroupModal()}>
                      新建分组
                    </Button>
                  )}
                  <Button type="primary" icon={<Plus size={14} />} disabled={dragSaving} onClick={onNewConnection}>
                    新建连接
                  </Button>
                </Space>
              }
            >
              <section className="saved-connections-pane" aria-label="已保存连接">
                {!grouped && (
                  <div className="connection-list-tools">
                    <Input
                      allowClear
                      autoComplete="off"
                      prefix={<Search size={14} aria-hidden="true" />}
                      aria-label="搜索已保存连接"
                      placeholder="搜索名称、主机、用户、分组或备注"
                      value={connectionQuery}
                      onChange={(event) => setConnectionQuery(event.target.value)}
                    />
                    <Select
                      className="connection-group-filter"
                      aria-label="筛选连接分组"
                      prefix={<Folder size={15} />}
                      value={selectedGroup === undefined ? -1 : groupNames.indexOf(selectedGroup)}
                      options={[{ label: "全部分组", value: -1 }, ...allGroups.map((g, i) => ({ label: g.label, value: i }))]}
                      onChange={(index) => setFilterGroup(groupNames[index])}
                    />
                    <div className="connection-list-shortcuts">
                      {reviewing && !connectionQuery.trim() && selectedGroup === undefined && fingerprints.batchCount > 1 && (
                        <Button onClick={fingerprints.reviewBatch} disabled={!!fingerprints.error}>批量核对</Button>
                      )}
                      {fingerprints.pendingCount > 0 && (
                        <Button className="fingerprint-filter" aria-pressed={reviewing} icon={<Fingerprint size={15} />}
                          onClick={() => {
                            if (!reviewing) {
                              setFilterGroup(undefined);
                              setConnectionQuery("");
                            }
                            setPendingOnly(!reviewing);
                          }}>
                          需核对 {fingerprints.pendingCount}
                        </Button>
                      )}
                      <Popover trigger="click" placement="bottomRight" open={showRecent} onOpenChange={setShowRecent}
                        content={<RecentConnections className="connection-manager-recent" connections={recentConnections}
                          onConnect={(connection) => { setShowRecent(false); onConnectSaved(connection); }} />}>
                        <Button icon={<History size={15} />}>最近连接</Button>
                      </Popover>
                    </div>
                  </div>
                )}
                {fingerprints.error && <Alert showIcon type="warning" title="无法读取服务器指纹" description={fingerprints.error}
                  action={<Button size="small" onClick={() => void fingerprints.refresh()}>重试</Button>} />}
                {!grouped && visibleConnections.length === 0 ? (
                  <Empty
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                    description={filtered ? "没有匹配的连接" : "暂无保存连接"}
                  />
                ) : (
                  <div ref={groupListRef} className={classNames("saved-group-list", !grouped && "is-flat", !!(connectionDrag.drag || groupDrag.drag) && "is-dragging")}>
                    <div className="connection-columns" aria-hidden="true">
                      <span>连接名称</span><span>主机地址</span><span>用户名</span><span>服务器指纹</span><span>操作</span>
                    </div>
                    {grouped ? allGroups.map((group) => (
                      <SavedGroupPanel
                        key={group.name}
                        group={group}
                        expanded={expandedGroups.has(group.name)}
                        renderConnection={renderConnection}
                        dropTarget={connectionDrag.drag?.target}
                        groupDragName={groupDrag.drag?.source}
                        groupDropTarget={groupDrag.drag?.target}
                        onToggle={() => toggleGroup(group.name)}
                        onManageGroupMcp={(name) => setMcpGroup({ name, id: groupIds[name] })}
                        onGroupDragMouseDown={handleGroupDragMouseDown}
                        onDeleteGroup={onDeleteGroup}
                        onRenameGroup={openGroupModal}
                        saving={saving}
                      />
                    )) : visibleConnections.map((connection) => renderConnection(connection))}
                  </div>
                )}
              </section>
              {fingerprints.dialog}
            </SettingsPage>
          ) : activeSection === "keys" ? (
            <KeyLibraryPanel active={active} />
          ) : activeSection === "sync" ? (
            <SyncSettingsPanel sync={sync} onOpenSecurity={() => setSecurityFor(account)}
              prefill={syncPrefill} onPrefilled={onSyncPrefilled} />
          ) : activeSection === "mcp" ? (
            <McpSettingsPanel
              active={active}
              savedConnections={savedConnections}
              groupNames={groupNames}
              connectionIds={connectionIds}
            />
          ) : activeSection === "preferences" ? (
            <PreferencesPanel {...preferences} />
          ) : activeSection === "about" ? (
            <AboutPanel updater={updater} />
          ) : (
            <ScriptLibraryPanel
              mode="manage"
              state={scriptLibraryState}
              saving={scriptsSaving}
              onSaveScripts={onSaveScripts}
            />
          )}
        </div>
        {account && securityFor === account && (
          <SyncSecurityDialog key={account} sync={sync} onClose={() => setSecurityFor(undefined)} />
        )}
        <Drawer
          rootClassName="connection-editor"
          rootStyle={{ position: "absolute" }}
          placement="right"
          size="min(520px, 100%)"
          getContainer={false}
          title={editingConnection ? "编辑连接" : "新建连接"}
          open={active && activeSection === "connections" && editorOpen}
          onClose={onCloseEditor}
          mask={{ closable: !saving }}
          keyboard={!saving}
          forceRender
          footer={(
            <Space wrap>
              <Button type="primary" loading={saving} onClick={onSaveAndConnect}>
                {editingConnection ? "保存修改并连接" : "保存并连接"}
              </Button>
              <Button disabled={saving} onClick={onSaveOnly}>仅保存</Button>
              <Button disabled={saving} onClick={onConnectFromForm}>仅连接</Button>
              <Tooltip title="关闭抽屉并丢弃草稿。点击蒙版关闭会保留草稿。" trigger={["hover", "focus"]}>
                <Button disabled={saving} onClick={onCancelEditor}>取消</Button>
              </Tooltip>
            </Space>
          )}
        >
          {editingConnection && (
            <Typography.Text className="editing-connection-hint" type="secondary">
              正在编辑：{formatConnectionTarget(editingConnection)}
            </Typography.Text>
          )}
          <Form<ConnectionForm>
            form={form}
            layout="vertical"
            autoComplete="off"
            initialValues={initialConnectionFormValues}
            disabled={saving}
          >
            <ConnectionFields authType={authType} groupNames={groupNames} mcpGroups={mcpGroups} onSelectPrivateKey={onSelectPrivateKey} />
            <AdvancedConnectionOptions />
          </Form>
        </Drawer>
        {active && activeSection === "connections" && importDropFeedback && (
          <div className={classNames(styles.importOverlay, importDropFeedback === "unsupported" && styles.unsupported)}>
            <div className={styles.importZone} role="status">
              <FileDown size={36} aria-hidden="true" />
              <strong>{importDropFeedback === "ready" ? "松开以导入连接" : "仅支持 StarSSH 连接 JSON 文件"}</strong>
              {importDropFeedback === "ready" && <span>StarSSH 连接 JSON 文件</span>}
            </div>
          </div>
        )}

        {mcpConnection ? (
          <SavedConnectionMcpModal
            key={mcpConnection.id}
            target={{ connection: mcpConnection }}
            controller={connectionIds}
            onClose={() => setMcpConnectionId(null)}
          />
        ) : mcpGroup !== null && groupNames.includes(mcpGroup.name) ? (
          <SavedConnectionMcpModal
            key={mcpGroup.id ?? mcpGroup.name}
            target={{ group: mcpGroup.name }}
            controller={connectionIds}
            onClose={() => setMcpGroup(null)}
          />
        ) : null}

        <ScopedModal
          title={groupDialog?.originalName === undefined ? "新建分组" : "重命名分组"}
          open={groupDialog !== null}
          onOk={() => void confirmGroupName()}
          onCancel={() => { if (!groupSaving) setGroupDialog(null); }}
          okText={groupDialog?.originalName === undefined ? "创建" : "保存"}
          cancelText="取消"
          confirmLoading={groupSaving}
          destroyOnHidden
          okButtonProps={{ disabled: !newGroupName.trim() || newGroupName.trim() === groupDialog?.originalName }}
        >
          <Form.Item validateStatus={groupError ? "error" : undefined} help={groupError || undefined}>
            <Input
              aria-label="分组名称"
              placeholder="分组名称"
              value={newGroupName}
              disabled={groupSaving}
              onChange={(event) => {
                setNewGroupName(event.target.value);
                setGroupError("");
              }}
              onPressEnter={() => void confirmGroupName()}
              autoComplete="off"
              autoFocus
            />
          </Form.Item>
        </ScopedModal>
        <div className="workspace-modal-layer" ref={modalLayer} />
      </section>
    </WorkspaceContainerProvider>
  );
}
