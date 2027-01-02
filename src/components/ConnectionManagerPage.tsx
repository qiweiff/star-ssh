import { errorText } from "../utils/errors";
import { getLocale, listSeparator, localizeMessage, mark, tr } from "../i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Alert, App as AntApp, Button, Drawer, Empty, Form, type FormInstance, Input, Popover, Space, Tooltip, Typography } from "antd";
import { ChevronsDownUp, ChevronsUpDown, FileDown, Fingerprint, FolderPlus, History, Plus, Search } from "lucide-react";
import type { ConnectionForm, SavedConnection, ScriptLibraryItem } from "../types";
import type { PanelDataStatus } from "../hooks/usePanelData";
import type { PreferencesController } from "../hooks/useAppPreferences";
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
  buildConnectionGroups, connectionGroupLabel, connectionGroupNames, defaultGroupLabel,
  formatConnectionTarget, initialConnectionFormValues,
} from "../utils/connections";
import { elementFromDropPoint, mouseDropTarget, reorderIds } from "../utils/dragDrop";
import { ScopedModal, useScopedModal, WorkspaceContainerProvider } from "../utils/tabScopedModal";
import styles from "./ConnectionManagerPage.module.css";

import { AboutPanel } from "./connection-manager/AboutPanel";
import PreferencesPanel from "./connection-manager/PreferencesPanel";
import { SettingsPage, SettingsSidebar, type ConnectionManagerSection } from "./connection-manager/SettingsLayout";
import { AdvancedConnectionOptions, ConnectionFields } from "./connection-manager/ConnectionFormFields";
import { RecentConnections } from "./connection-manager/RecentConnections";
import { useGroupExpansion } from "./connection-manager/useGroupExpansion";
import { useConnectionFingerprints } from "./connection-manager/ConnectionFingerprints";
import { needsReview } from "../utils/connectionFingerprints";
import { SavedConnectionRow, SavedGroupPanel, type ConnectionDropTarget, type GroupDropTarget } from "./connection-manager/SavedConnectionGroup";

type ConnectionManagerPageProps = {
  updater: AppUpdate;
  active: boolean;
  activeSection: ConnectionManagerSection;
  preferences: PreferencesController;
  preferencesEntry: { appearance: boolean; revision: number };
  onSectionChange: (section: ConnectionManagerSection) => void;
  refreshKey: number;
  tabMcp?: { connection: SavedConnection; onClose: () => void };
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
  onDeleteGroup: (groupName: string) => Promise<boolean>;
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
  preferencesEntry,
  onSectionChange,
  refreshKey,
  tabMcp,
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
  const [customGroups, setCustomGroups] = useState<string[]>([""]);
  const [groupIds, setGroupIds] = useState<Record<string, string>>({});
  const [connectionQuery, setConnectionQuery] = useState("");
  const [pendingOnly, setPendingOnly] = useState(false);
  const [showRecent, setShowRecent] = useState(false);
  // Toolbar shortcuts can switch sections while the dialog is displaying recovery codes.
  const account = sync.status ? JSON.stringify([sync.status.server, sync.status.username]) : undefined;
  const [securityFor, setSecurityFor] = useState<string>();
  useEffect(() => setSecurityFor(undefined), [account]);
  const fingerprints = useConnectionFingerprints(active && activeSection === "connections", sync, savedConnections);
  const { records } = fingerprints;
  const query = connectionQuery.trim().toLowerCase();
  const reviewing = pendingOnly && fingerprints.pendingCount > 0;
  const { filtered, collapsed, setCollapsed, toggle, expand, rename } = useGroupExpansion(query, reviewing);
  const [importDropFeedback, setImportDropFeedback] = useState<"ready" | "unsupported" | null>(null);
  const connectionIds = useAiConnectionIds(active || !!tabMcp, refreshKey);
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
      .catch((error) => { if (!disposed) message.error(localizeMessage(errorText(error))); });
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
          setConnectionQuery("");
          setPendingOnly(false);
          expand(names);
          const shared = names.filter((name) => mcpGroups.has(name));
          if (shared.length) {
            message.warning(tr("已导入「{0}」，已授权的 AI 可通过「{1}」的分组 ID 访问此连接。", connection.name, shared.map(connectionGroupLabel).join(listSeparator())));
          } else {
            message.success(tr("已导入连接：{0}", connection.name));
          }
        } catch (error) {
          const fileName = path.split(/[/\\]/).pop();
          message.error(tr("无法导入 {0}：{1}", fileName, localizeMessage(errorText(error))));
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
  }, [active, activeSection, editorOpen, message, onImportConnection, mcpGroups, expand]);

  const [groupDialog, setGroupDialog] = useState<{ originalName?: string } | null>(null);
  const [newGroupName, setNewGroupName] = useState("");
  const [groupSaving, setGroupSaving] = useState(false);
  const [groupError, setGroupError] = useState("");

  const groupListRef = useRef<HTMLDivElement>(null);
  const [dragSaving, setDragSaving] = useState(false);

  const locale = getLocale();
  const allGroups = useMemo(
    () => buildConnectionGroups(savedConnections, customGroups),
    [savedConnections, customGroups, locale],
  );
  const groupNames = useMemo(
    () => allGroups.map((group) => group.name),
    [allGroups],
  );
  useEffect(() => {
    if (!active || activeSection !== "connections") setShowRecent(false);
  }, [active, activeSection]);
  useEffect(() => {
    if (!fingerprints.pendingCount && records.size) setPendingOnly(false);
  }, [fingerprints.pendingCount, records]);
  const visibleGroups = useMemo(() => {
    if (!filtered) return allGroups;
    return allGroups.flatMap((group) => {
      const groupMatches = group.label.toLowerCase().includes(query);
      const totalCount = group.connections.length;
      if (groupMatches && !reviewing) return [{ ...group, totalCount }];
      const connections = group.connections.filter((connection) => {
        const record = records.get(connection.id);
        if (reviewing && (!record || !needsReview(record))) return false;
        return groupMatches || [connection.name, connection.host, connection.username, connection.notes]
          .some((value) => value?.toLowerCase().includes(query));
      });
      return connections.length ? [{ ...group, connections, totalCount }] : [];
    });
  }, [allGroups, filtered, query, reviewing, records]);
  const anyExpanded = visibleGroups.some((group) => !collapsed.has(group.name));

  const canDrag = active && activeSection === "connections" && !filtered
    && !editorOpen && !saving && !groupDialog && !dragSaving;

  async function saveDrag(change: () => Promise<void>) {
    setDragSaving(true);
    try {
      await change();
    } catch (error) {
      message.error(localizeMessage(errorText(error)));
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
          message.info(tr("此连接已在目标分组中"));
          return;
        }
        if (mcpGroups.has(target.group)) {
          const confirmed = await modal.confirm({
            getContainer: () => getModalLayer() ?? document.body,
            title: tr("加入分组「{0}」？", connectionGroupLabel(target.group)),
            content: tr("已授权的 AI 可通过该分组的 MCP 连接 ID 访问「{0}」。", connection.name),
            okText: tr("加入分组"), cancelText: tr("取消"),
          });
          if (!confirmed) return;
        }
      }
      await onMoveConnection(id, target);
      expand([target.group]);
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
      const hit = mouseDropTarget(groupListRef.current, "[data-conn-id], [data-saved-group]", point);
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
    if (name === defaultGroupLabel() || groupNames.includes(name)) {
      setGroupError(mark("该分组名称已存在"));
      return;
    }

    setGroupSaving(true);
    setGroupError("");
    try {
      if (originalName !== undefined) {
        setCustomGroups(await onRenameGroup(originalName, name));
        setMcpGroup((current) => current?.name === originalName ? { ...current, name } : current);
        void connectionIds.refresh();
        rename(originalName, name);
      } else {
        const next = [...customGroups, name];
        await invoke("save_custom_groups", { groups: next, expected: customGroups });
        setCustomGroups(next);
        setConnectionQuery("");
        setPendingOnly(false);
        expand([name]);
      }
      setGroupDialog(null);
    } catch (error) {
      setGroupError(errorText(error));
    } finally {
      setGroupSaving(false);
    }
  }

  function renderConnection(connection: SavedConnection, groupName: string) {
    const { source, target } = connectionDrag.drag ?? {};
    return (
      <SavedConnectionRow
        key={connection.id}
        connection={connection}
        fingerprint={fingerprints.review(connection)}
        groupName={groupName}
        dragId={source?.group === groupName ? source.id : undefined}
        dropTarget={target?.group === groupName ? target : undefined}
        onConnect={() => onConnectSaved(connection)}
        onEdit={() => onEditSaved(connection)}
        onManageMcp={() => setMcpConnectionId(connection.id)}
        onDelete={() => onDeleteSaved(connection.id)}
        onExport={() => onExportConnectionFile(connection.id)}
        onDragMouseDown={canDrag ? handleDragMouseDown : undefined}
      />
    );
  }

  return <>
    <WorkspaceContainerProvider value={getModalLayer}>
      <section className="connection-manager" aria-label={tr("配置中心")} ref={pageRef}>
        <SettingsSidebar current={activeSection} onChange={onSectionChange} newVersion={updater.newVersion} />
        <div className="connection-manager-content">
          {activeSection === "connections" ? (
            <SettingsPage
              section="connections"
              subtitle={tr("{0} 个连接 · {1} 个分组", savedConnections.length, groupNames.length)}
              help={tr("点击指纹状态可核对服务器身份。拖动左侧手柄可排序或移动连接，按住 Ctrl 拖动可加入另一组。筛选时暂停拖动。拖入 StarSSH 的 JSON 文件可导入连接。")}
              bodyClassName="connection-manager-connections"
              actions={
                <Space>
                  <Button icon={<FolderPlus size={15} />} disabled={dragSaving} onClick={() => openGroupModal()}>
                    {tr("新建分组")}
                  </Button>
                  <Button type="primary" icon={<Plus size={14} />} disabled={dragSaving} onClick={onNewConnection}>
                    {tr("新建连接")}
                  </Button>
                </Space>
              }
            >
              <section className="saved-connections-pane" aria-label={tr("已保存连接")}>
                <div className="connection-list-tools">
                  <Input
                    allowClear
                    autoComplete="off"
                    prefix={<Search size={14} aria-hidden="true" />}
                    aria-label={tr("搜索已保存连接")}
                    placeholder={tr("搜索名称、主机、用户、分组或备注")}
                    value={connectionQuery}
                    onChange={(event) => setConnectionQuery(event.target.value)}
                  />
                  <div className="connection-list-shortcuts">
                    {reviewing && !query && fingerprints.batchCount > 1 && (
                      <Button onClick={fingerprints.reviewBatch} disabled={!!fingerprints.error}>{tr("批量核对")}</Button>
                    )}
                    {fingerprints.pendingCount > 0 && (
                      <Button className="fingerprint-filter" aria-pressed={reviewing} icon={<Fingerprint size={15} />}
                        onClick={() => {
                          if (!reviewing) setConnectionQuery("");
                          setPendingOnly(!reviewing);
                        }}>
                        {tr("需核对 {0}", fingerprints.pendingCount)}
                      </Button>
                    )}
                    <Button
                      icon={anyExpanded ? <ChevronsDownUp size={15} /> : <ChevronsUpDown size={15} />}
                      disabled={!visibleGroups.length}
                      onClick={() => setCollapsed(new Set(anyExpanded ? visibleGroups.map((group) => group.name) : []))}
                    >
                      {anyExpanded ? tr("全部折叠") : tr("全部展开")}
                    </Button>
                    <Popover trigger="click" placement="bottomRight" open={showRecent} onOpenChange={setShowRecent}
                      content={<RecentConnections className="connection-manager-recent" connections={recentConnections}
                        onConnect={(connection) => { setShowRecent(false); onConnectSaved(connection); }} />}>
                      <Button icon={<History size={15} />}>{tr("最近连接")}</Button>
                    </Popover>
                  </div>
                </div>
                {fingerprints.error && <Alert showIcon type="warning" title={tr("无法读取服务器指纹")} description={fingerprints.error}
                  action={<Button size="small" onClick={() => void fingerprints.refresh()}>{tr("重试")}</Button>} />}
                {visibleGroups.length === 0 ? (
                  <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={tr("没有匹配的连接")} />
                ) : (
                  <div ref={groupListRef} className={classNames("saved-group-list", !!(connectionDrag.drag || groupDrag.drag) && "is-dragging")}>
                    <div className="connection-columns" aria-hidden="true">
                      <span>{tr("连接名称")}</span><span>{tr("主机地址")}</span><span>{tr("用户名")}</span><span>{tr("服务器指纹")}</span><span>{tr("操作")}</span>
                    </div>
                    {visibleGroups.map((group) => (
                      <SavedGroupPanel
                        key={group.name}
                        group={group}
                        expanded={!collapsed.has(group.name)}
                        renderConnection={renderConnection}
                        dropTarget={connectionDrag.drag?.target}
                        groupDragName={groupDrag.drag?.source}
                        groupDropTarget={groupDrag.drag?.target}
                        onToggle={() => toggle(group.name)}
                        onManageGroupMcp={(name) => setMcpGroup({ name, id: groupIds[name] })}
                        onGroupDragMouseDown={canDrag ? handleGroupDragMouseDown : undefined}
                        onDeleteGroup={async (name) => {
                          if (await onDeleteGroup(name)) expand([name]);
                        }}
                        onRenameGroup={openGroupModal}
                        saving={saving || dragSaving || groupSaving}
                      />
                    ))}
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
              account={account}
              refreshKey={refreshKey}
              savedConnections={savedConnections}
              groupNames={groupNames}
              connectionIds={connectionIds}
            />
          ) : activeSection === "preferences" ? (
            <PreferencesPanel key={preferencesEntry.revision} active={active} preferences={preferences}
              appearance={preferencesEntry.appearance} onAbout={() => onSectionChange("about")} />
          ) : activeSection === "about" ? (
            <AboutPanel updater={updater} />
          ) : (
            <ScriptLibraryPanel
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
          title={editingConnection ? tr("编辑连接") : tr("新建连接")}
          open={active && activeSection === "connections" && editorOpen}
          onClose={onCloseEditor}
          mask={{ closable: !saving }}
          keyboard={!saving}
          forceRender
          footer={(
            <Space wrap>
              <Button type="primary" loading={saving} onClick={onSaveAndConnect}>
                {editingConnection ? tr("保存修改并连接") : tr("保存并连接")}
              </Button>
              <Button disabled={saving} onClick={onSaveOnly}>{tr("仅保存")}</Button>
              <Button disabled={saving} onClick={onConnectFromForm}>{tr("仅连接")}</Button>
              <Tooltip title={tr("关闭抽屉并丢弃草稿。点击蒙版关闭会保留草稿。")} trigger={["hover", "focus"]}>
                <Button disabled={saving} onClick={onCancelEditor}>{tr("取消")}</Button>
              </Tooltip>
            </Space>
          )}
        >
          {editingConnection && (
            <Typography.Text className="editing-connection-hint" type="secondary">
              {tr("正在编辑：{0}", formatConnectionTarget(editingConnection))}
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
              <strong>{importDropFeedback === "ready" ? tr("松开以导入连接") : tr("仅支持 StarSSH 连接 JSON 文件")}</strong>
              {importDropFeedback === "ready" && <span>{tr("StarSSH 连接 JSON 文件")}</span>}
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
          title={groupDialog?.originalName === undefined ? tr("新建分组") : tr("重命名分组")}
          open={groupDialog !== null}
          onOk={() => void confirmGroupName()}
          onCancel={() => { if (!groupSaving) setGroupDialog(null); }}
          okText={groupDialog?.originalName === undefined ? tr("创建") : tr("保存")}
          cancelText={tr("取消")}
          confirmLoading={groupSaving}
          destroyOnHidden
          okButtonProps={{ disabled: !newGroupName.trim() || newGroupName.trim() === groupDialog?.originalName }}
        >
          <Form.Item validateStatus={groupError ? "error" : undefined} help={localizeMessage(groupError) || undefined}>
            <Input
              aria-label={tr("分组名称")}
              placeholder={tr("分组名称")}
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
    {/* The tab menu is global. Its dialog must remain visible when this page is hidden. */}
    {tabMcp && (
      <SavedConnectionMcpModal
        key={tabMcp.connection.id}
        target={{ connection: tabMcp.connection }}
        controller={connectionIds}
        onClose={tabMcp.onClose}
      />
    )}
  </>;
}
