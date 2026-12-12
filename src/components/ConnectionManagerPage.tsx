import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { App as AntApp, Button, Drawer, Empty, Form, type FormInstance, Input, Space, Tooltip, Typography } from "antd";
import { Bot, Cloud, Code2, FileDown, Info, Plus, Server, Settings } from "lucide-react";
import type { ConnectionForm, SavedConnection, ScriptLibraryItem } from "../types";
import type { PanelDataStatus } from "../hooks/usePanelData";
import { ScriptLibraryPanel } from "./ScriptLibraryPanel";
import { McpSettingsPanel } from "./McpSettingsPanel";
import { SavedConnectionMcpModal } from "./SavedConnectionMcpModal";
import { useAiConnectionIds } from "../hooks/useAiConnectionIds";
import { useMouseDrag } from "../hooks/useMouseDrag";
import type { ConfigSync } from "../hooks/useConfigSync";
import type { AppUpdate } from "../hooks/useAppUpdate";
import { SyncSettingsPanel } from "./SyncSettingsPanel";
import { buildConnectionGroups, formatConnectionTarget, initialConnectionFormValues } from "../utils/connections";
import { elementFromDropPoint, mouseDropTarget, reorderIds } from "../utils/dragDrop";
import { ScopedModal, WorkspaceContainerProvider } from "../utils/tabScopedModal";
import styles from "./ConnectionManagerPage.module.css";

import { AboutPanel } from "./connection-manager/AboutPanel";
import { AdvancedConnectionOptions, ConnectionFields } from "./connection-manager/ConnectionFormFields";
import { PreferencesPanel, type PreferencesPanelProps } from "./connection-manager/PreferencesPanel";
import { RecentConnections } from "./connection-manager/RecentConnections";
import { SavedGroupPanel, type ConnectionDropTarget, type GroupDropTarget } from "./connection-manager/SavedConnectionGroup";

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
};

export type ConnectionManagerSection = "connections" | "scripts" | "sync" | "mcp" | "preferences" | "about";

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
}: ConnectionManagerPageProps) {
  const { message } = AntApp.useApp();
  const pageRef = useRef<HTMLElement>(null);
  const modalLayer = useRef<HTMLDivElement>(null);
  const getModalLayer = useCallback(() => modalLayer.current, []);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set([""]));
  const [customGroups, setCustomGroups] = useState<string[]>([""]);
  const [groupIds, setGroupIds] = useState<Record<string, string>>({});
  const [connectionQuery, setConnectionQuery] = useState("");
  const [importDropFeedback, setImportDropFeedback] = useState<"ready" | "unsupported" | null>(null);
  const connectionIds = useAiConnectionIds(active, refreshKey);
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
          setExpandedGroups((groups) => new Set(groups).add(connection.group));
          message.success(`已导入连接：${connection.name}`);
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
  }, [active, activeSection, editorOpen, message, onImportConnection]);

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
    () => allGroups.map((group) => group.name).filter(Boolean),
    [allGroups],
  );
  const groups = useMemo(() => {
    const query = connectionQuery.trim().toLowerCase();
    if (!query) return allGroups;

    return allGroups.map((group) => ({
      ...group,
      connections: group.connections.filter((connection) =>
        [connection.name, connection.host, connection.username, connection.group, connection.notes]
          .some((value) => value?.toLowerCase().includes(query)),
      ),
    })).filter((group) => group.connections.length > 0);
  }, [allGroups, connectionQuery]);

  const canDrag = active && activeSection === "connections" && !connectionQuery.trim()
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

  const connectionDrag = useMouseDrag<string, ConnectionDropTarget>((id, target) => {
    void saveDrag(() => onMoveConnection(id, target));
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
    connectionDrag.start(event, id, (point) => {
      const hit = mouseDropTarget(groupListRef.current, "[data-conn-id], [data-group-name]", point);
      if (!hit) return;
      const anchorId = hit.element.dataset.connId;
      const groupName = hit.element.closest<HTMLElement>("[data-saved-group]")?.dataset.savedGroup;
      if (groupName === undefined || anchorId === id || (!anchorId && groupName === group)) return;
      return { group: groupName, anchorId, above: hit.above };
    });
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
    if (groupNames.includes(name)) {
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
        <aside className="connection-manager-sidebar">
          <div className="connection-manager-sidebar-title">设置</div>
          <button
            type="button"
            className="connection-manager-nav-item"
            aria-current={activeSection === "connections" ? "page" : undefined}
            onClick={() => onSectionChange("connections")}
          >
            <Server size={16} />
            <span>连接管理</span>
          </button>
          <button
            type="button"
            className="connection-manager-nav-item"
            aria-current={activeSection === "sync" ? "page" : undefined}
            onClick={() => onSectionChange("sync")}
          >
            <Cloud size={16} />
            <span>配置同步</span>
          </button>
          <button
            type="button"
            className="connection-manager-nav-item"
            aria-current={activeSection === "mcp" ? "page" : undefined}
            onClick={() => onSectionChange("mcp")}
          >
            <Bot size={16} />
            <span>AI / MCP</span>
          </button>
          <button
            type="button"
            className="connection-manager-nav-item"
            aria-current={activeSection === "scripts" ? "page" : undefined}
            onClick={() => onSectionChange("scripts")}
          >
            <Code2 size={16} />
            <span>脚本库管理</span>
          </button>
          <button
            type="button"
            className="connection-manager-nav-item"
            aria-current={activeSection === "preferences" ? "page" : undefined}
            onClick={() => onSectionChange("preferences")}
          >
            <Settings size={16} />
            <span>偏好设置</span>
          </button>
          <button
            type="button"
            className="connection-manager-nav-item"
            aria-current={activeSection === "about" ? "page" : undefined}
            onClick={() => onSectionChange("about")}
          >
            <Info size={16} />
            <span>关于</span>
          </button>
        </aside>

        <div className={classNames(
          "connection-manager-content",
          activeSection === "connections" && "connection-manager-connections",
        )}>
          {activeSection === "connections" ? (
            <section className="saved-connections-pane">
              <div className="saved-connections-header">
                <Typography.Title level={5}>已保存连接</Typography.Title>
                <Space wrap>
                  <Tooltip title="创建空分组">
                      <Button
                        size="small"
                        type="text"
                        icon={<Plus size={14} />}
                        disabled={dragSaving}
                        onClick={() => openGroupModal()}
                      >
                      分组
                    </Button>
                  </Tooltip>
                  <Button
                    type="primary"
                    icon={<Plus size={14} />}
                    disabled={dragSaving}
                    onClick={onNewConnection}
                  >
                    新建连接
                  </Button>
                </Space>
              </div>

              <Input
                allowClear
                size="small"
                placeholder="搜索名称、主机、用户、分组或备注"
                value={connectionQuery}
                onChange={(event) => setConnectionQuery(event.target.value)}
              />
              {groups.length === 0 ? (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description={connectionQuery ? "没有匹配的连接" : "暂无保存连接"}
                />
              ) : (
                <div ref={groupListRef} className={`saved-group-list${connectionDrag.drag || groupDrag.drag ? " is-dragging" : ""}`}>
                  {groups.map((group) => (
                    <SavedGroupPanel
                      key={group.name}
                      group={group}
                      expanded={Boolean(connectionQuery.trim()) || expandedGroups.has(group.name)}
                      dragId={connectionDrag.drag?.source}
                      dropTarget={connectionDrag.drag?.target}
                      groupDragName={groupDrag.drag?.source}
                      groupDropTarget={groupDrag.drag?.target}
                      onToggle={() => toggleGroup(group.name)}
                      onConnect={onConnectSaved}
                      onEdit={onEditSaved}
                      onManageMcp={(connection) => setMcpConnectionId(connection.id)}
                      onManageGroupMcp={(name) => setMcpGroup({ name, id: groupIds[name] })}
                      onDelete={onDeleteSaved}
                      onExport={onExportConnectionFile}
                      onDragMouseDown={handleDragMouseDown}
                      onGroupDragMouseDown={handleGroupDragMouseDown}
                      onDeleteGroup={onDeleteGroup}
                      onRenameGroup={openGroupModal}
                      saving={saving}
                    />
                  ))}
                </div>
              )}
            </section>
          ) : activeSection === "sync" ? (
            <section className="connection-manager-sync-pane">
              <div className="connection-manager-section-header">
                <Typography.Title level={5}>配置同步</Typography.Title>
                <Typography.Text type="secondary">
                  前台活跃时，每分钟检查连接、分组、脚本库和自建 CA 的更新。
                </Typography.Text>
              </div>
              <SyncSettingsPanel sync={sync} />
            </section>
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
          {activeSection === "connections" && (
            <RecentConnections
              className="connection-manager-recent"
              connections={recentConnections}
              onConnect={onConnectSaved}
            />
          )}
        </div>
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
            <ConnectionFields authType={authType} groupNames={groupNames} onSelectPrivateKey={onSelectPrivateKey} />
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
