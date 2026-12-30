import { useEffect, useMemo, useState, type MouseEvent } from "react";
import {
  App as AntApp,
  Button,
  Form,
  type FormInstance,
  Input,
  List,
  Popconfirm,
  Space,
  Table,
  Tooltip,
  Typography,
  type TableProps,
} from "antd";
import { ScopedModal as Modal } from "../utils/tabScopedModal";
import { ClipboardPenLine, GripVertical, Play, Plus, RefreshCw, Settings, Trash2 } from "lucide-react";
import { useMouseDrag } from "../hooks/useMouseDrag";
import { mouseDropTarget, reorderIds } from "../utils/dragDrop";
import type { DockSide } from "../utils/workspaceTabs";
import type { PanelDataStatus } from "../hooks/usePanelData";
import { PanelData } from "./PanelData";
import { SettingsPage } from "./connection-manager/SettingsLayout";
import type { ScriptLibraryItem } from "../types";

type ScriptLibraryPanelProps = {
  state: PanelDataStatus<ScriptLibraryItem[]>;
  mode: "manage" | "use";
  side?: DockSide;
  connected?: boolean;
  saving?: boolean;
  onSaveScripts?: (scripts: ScriptLibraryItem[]) => void | Promise<void>;
  onUseScript?: (script: ScriptLibraryItem) => void | Promise<void>;
  onOpenManager?: () => void;
};

type ScriptFormValues = {
  name: string;
  content: string;
  description?: string;
};

type ScriptDropTarget = { id: string; above: boolean };

function scriptFields({ name, content, description }: ScriptLibraryItem): ScriptFormValues {
  return { name, content, description };
}

function matchesScript(values: ScriptFormValues, script: ScriptLibraryItem) {
  return values.name === script.name && values.content === script.content &&
    (values.description ?? "") === (script.description ?? "");
}

export function ScriptLibraryPanel({
  state,
  mode,
  side = "left",
  connected = false,
  saving = false,
  onSaveScripts,
  onUseScript,
  onOpenManager,
}: ScriptLibraryPanelProps) {
  const { message } = AntApp.useApp();
  const [form] = Form.useForm<ScriptFormValues>();
  const [editingScript, setEditingScript] = useState<ScriptLibraryItem | null>(null);
  const [modalOpen, setModalOpen] = useState(false);

  const sortedScripts = useMemo(
    () =>
      [...(state.data ?? [])].sort(
        (left, right) => left.sortOrder - right.sortOrder || right.createdAt - left.createdAt,
      ),
    [state.data],
  );

  const canEdit = state.loaded && !state.loading && !saving && Boolean(onSaveScripts);
  const canMove = mode === "manage" && canEdit && !modalOpen && sortedScripts.length > 1;
  const { drag, start } = useMouseDrag<string, ScriptDropTarget>(moveScript, canMove);

  function startScriptDrag(event: MouseEvent<HTMLElement>, source: string) {
    if (!canMove || event.button !== 0) return;
    const root = event.currentTarget.closest<HTMLElement>(".script-library-manager");
    if (!root) return;
    event.preventDefault();
    start(event, source, (point) => {
      const hit = mouseDropTarget(root, "tr[data-row-key]", point);
      const id = hit?.element.dataset.rowKey;
      if (hit && id && id !== source) return { id, above: hit.above };
    }, root);
  }

  async function moveScript(source: string, target: ScriptDropTarget) {
    if (!canMove || !onSaveScripts) return;
    const order = reorderIds(sortedScripts.map((script) => script.id), source, target.id, target.above);
    if (!order) return;
    const byId = new Map(sortedScripts.map((script) => [script.id, script]));
    const reordered = order.map((id, sortOrder) => ({ ...byId.get(id)!, sortOrder }));
    try {
      await onSaveScripts(reordered);
    } catch (error) {
      message.error(String(error));
    }
  }

  useEffect(() => {
    if (!modalOpen || !editingScript || !state.data) return;
    const current = state.data.find((s) => s.id === editingScript.id);
    if (current === editingScript || !matchesScript(form.getFieldsValue(true), editingScript)) return;
    if (current) {
      form.setFieldsValue(scriptFields(current));
      setEditingScript(current);
    } else {
      setModalOpen(false);
      setEditingScript(null);
    }
  }, [editingScript, form, modalOpen, state.data]);

  function openCreateModal() {
    setEditingScript(null);
    form.resetFields();
    setModalOpen(true);
  }

  function openEditModal(script: ScriptLibraryItem) {
    setEditingScript(script);
    form.setFieldsValue(scriptFields(script));
    setModalOpen(true);
  }

  async function saveForm() {
    if (!onSaveScripts) {
      return;
    }

    const values = await form.validateFields();
    if (editingScript && matchesScript(values, editingScript)) {
      setModalOpen(false);
      return;
    }
    const now = Date.now();
    const current = sortedScripts.find((s) => s.id === editingScript?.id);
    const stale = Boolean(editingScript && (!current || !matchesScript(editingScript, current)));
    const nextScript: ScriptLibraryItem = {
      id: (stale ? undefined : editingScript?.id) ?? `script-${crypto.randomUUID()}`,
      name: stale ? `${values.name.trim()}（草稿副本）` : values.name.trim(),
      content: values.content,
      description: values.description?.trim() || "",
      sortOrder: current && !stale ? current.sortOrder : (sortedScripts[sortedScripts.length - 1]?.sortOrder ?? -1) + 1,
      createdAt: editingScript?.createdAt ?? now,
      updatedAt: now,
    };
    const nextScripts = editingScript && !stale
      ? sortedScripts.map((script) => (script.id === editingScript.id ? nextScript : script))
      : [...sortedScripts, nextScript];

    try { await onSaveScripts(nextScripts); } catch (error) { message.error(String(error)); return; }
    setModalOpen(false);
    message.success(stale ? "原脚本已变更，草稿已保存为副本" : editingScript ? "脚本已更新" : "脚本已添加");
  }

  async function deleteScript(id: string) {
    if (!onSaveScripts) {
      return;
    }
    try {
      await onSaveScripts(sortedScripts.filter((script) => script.id !== id));
      message.success("脚本已删除");
    } catch (error) {
      message.error(String(error));
    }
  }

  const columns: TableProps<ScriptLibraryItem>["columns"] = [
    {
      key: "move",
      width: 40,
      align: "center",
      render: (_, record, index) => (
        <Tooltip title="拖动排序，也可按 ↑ ↓ 调整位置" open={drag ? false : undefined}>
          <Button
            type="text"
            size="small"
            className="script-drag-handle"
            icon={<GripVertical size={16} aria-hidden="true" />}
            aria-label={`调整「${record.name}」的顺序`}
            aria-keyshortcuts="ArrowUp ArrowDown"
            aria-disabled={!canMove}
            disabled={sortedScripts.length < 2}
            onMouseDown={(event) => startScriptDrag(event, record.id)}
            onKeyDown={(event) => {
              if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
              event.preventDefault();
              if (!canMove || drag) return;
              const above = event.key === "ArrowUp";
              const neighbor = sortedScripts[index + (above ? -1 : 1)];
              if (neighbor) void moveScript(record.id, { id: neighbor.id, above });
            }}
          />
        </Tooltip>
      ),
    },
    {
      title: "名称",
      dataIndex: "name",
      width: "20%",
      render: (value) => <Typography.Text strong>{value}</Typography.Text>,
    },
    {
      title: "脚本内容",
      dataIndex: "content",
      render: (value: string) => (
        <Typography.Paragraph code ellipsis={{ rows: 2 }} className="script-library-code-preview">
          {value}
        </Typography.Paragraph>
      ),
    },
    {
      title: "描述",
      dataIndex: "description",
      width: "24%",
      render: (value?: string) => value ? <Typography.Text ellipsis={{ tooltip: true }}>{value}</Typography.Text> : "-",
    },
    {
      title: "操作",
      width: 88,
      align: "center",
      fixed: "right",
      render: (_, record) => (
        <Space size={6}>
          <Tooltip title="编辑">
            <Button
              size="small"
              aria-label="编辑脚本"
              disabled={!canEdit}
              icon={<ClipboardPenLine size={14} />}
              onClick={() => openEditModal(record)}
            />
          </Tooltip>
          <Popconfirm
            title="删除脚本"
            description={`确认删除「${record.name}」？`}
            okText="删除"
            cancelText="取消"
            onConfirm={() => void deleteScript(record.id)}
          >
            <Tooltip title="删除">
              <Button size="small" danger disabled={!canEdit} aria-label="删除脚本" icon={<Trash2 size={14} />} />
            </Tooltip>
          </Popconfirm>
        </Space>
      ),
    },
  ];

  const managerActions = (
    <Space>
      <Button icon={<RefreshCw size={14} />} loading={state.loading} disabled={saving} onClick={() => void state.refresh()}>
        刷新
      </Button>
      <Button type="primary" icon={<Plus size={14} />} disabled={!canEdit} onClick={openCreateModal}>
        添加脚本
      </Button>
    </Space>
  );

  if (mode === "manage") {
    return (
      <SettingsPage
        section="scripts"
        help={<ScriptLibraryHelp />}
        actions={managerActions}
        bodyClassName="script-library-manager"
      >
        <PanelData state={state} label="正在读取脚本库" skeletonColumns={columns} empty={sortedScripts.length ? undefined : "暂无脚本"}>
          <Table<ScriptLibraryItem>
            rowKey="id"
            size="small"
            columns={columns}
            dataSource={sortedScripts}
            pagination={false}
            className={drag ? "script-drag-active" : undefined}
            rowClassName={({ id }) => {
              if (drag?.source === id) return "script-is-dragging";
              if (drag?.target?.id === id) return drag.target.above ? "script-drop-above" : "script-drop-below";
              return "";
            }}
            scroll={{ x: 620 }}
          />
        </PanelData>
        <ScriptFormatNote />
        <ScriptEditorModal
          open={modalOpen}
          editing={Boolean(editingScript)}
          form={form}
          saving={saving}
          onCancel={() => setModalOpen(false)}
          onSave={() => void saveForm()}
        />
      </SettingsPage>
    );
  }

  const quickActions = (
    <div className="script-library-panel-actions">
      <Button size="small" icon={<Settings size={14} />} onClick={onOpenManager}>
        管理脚本
      </Button>
      <Tooltip title="刷新脚本库">
        <Button
          size="small"
          aria-label="刷新脚本库"
          icon={<RefreshCw size={14} />}
          loading={state.loading}
          onClick={() => void state.refresh()}
        />
      </Tooltip>
    </div>
  );

  return (
    <section className={`script-library-panel script-library-panel-${side}`}>
      <div className="script-library-panel-header">
        <Typography.Title level={5}>脚本库</Typography.Title>
        <Typography.Text type="secondary">
          {connected ? "点击「使用」，命令会逐行发送到另一侧选中的终端。" : "请在另一侧选中已连接的终端。"}
        </Typography.Text>
      </div>
      {side === "left" ? quickActions : null}
      <PanelData state={state} label="正在读取脚本库" layout="list" empty={sortedScripts.length ? undefined : "暂无脚本"}>
        <List
          className="script-library-list"
          dataSource={sortedScripts}
          renderItem={(script) => (
            <List.Item
              actions={[
                <Button
                  key="use"
                  size="small"
                  type="primary"
                  icon={<Play size={14} />}
                  disabled={!connected}
                  onClick={() => void onUseScript?.(script)}
                >
                  使用
                </Button>,
              ]}
            >
              <List.Item.Meta
                title={script.name}
                description={
                  <Space direction="vertical" size={2} className="script-library-list-meta">
                    {script.description ? <span>{script.description}</span> : null}
                    <Typography.Text code>{script.content}</Typography.Text>
                  </Space>
                }
              />
            </List.Item>
          )}
        />
      </PanelData>
      {side === "right" ? quickActions : null}
    </section>
  );
}

function ScriptLibraryHelp() {
  return (
    <div className="script-library-help">
      保存常用命令，下次就不用重复输入。比如，把 <code>df -h</code> 存为脚本，就能一键查看磁盘空间。
      <ol>
        <li>在 SSH 工作区点标签栏的「＋」→<strong>「脚本库」</strong>。</li>
        <li>在<strong>另一侧</strong>选中已连接的终端。点击脚本旁的<strong>「使用」</strong>，命令会逐行发送到该终端并执行。</li>
      </ol>
    </div>
  );
}

function ScriptFormatNote() {
  return (
    <div className="script-format-note">
      <Typography.Text strong>格式说明</Typography.Text>
      <Typography.Text type="secondary">
        命令按行发送。要发送控制键，请让 <Typography.Text code>^C</Typography.Text>、
        <Typography.Text code>^D</Typography.Text> 或 <Typography.Text code>^Z</Typography.Text> 单独占一行。
      </Typography.Text>
    </div>
  );
}

type ScriptEditorModalProps = {
  open: boolean;
  editing: boolean;
  form: FormInstance<ScriptFormValues>;
  saving: boolean;
  onCancel: () => void;
  onSave: () => void;
};

function ScriptEditorModal({
  open,
  editing,
  form,
  saving,
  onCancel,
  onSave,
}: ScriptEditorModalProps) {
  return (
    <Modal
      title={editing ? "编辑脚本" : "添加脚本"}
      open={open}
      onOk={onSave}
      onCancel={onCancel}
      okText="保存"
      cancelText="取消"
      confirmLoading={saving}
      width={660}
      destroyOnHidden
    >
      <Form form={form} layout="vertical" autoComplete="off">
        <Form.Item name="name" label="脚本名称" rules={[{ required: true, message: "请输入脚本名称" }]}>
          <Input placeholder="例如：重启服务" maxLength={80} />
        </Form.Item>
        <Form.Item
          name="content"
          label="脚本内容"
          rules={[{ required: true, message: "请输入脚本内容" }]}
          extra="每一行都会追加回车发送。"
        >
          <Input.TextArea
            rows={8}
            placeholder={"tmux a\n^C\nnpm run start"}
            className="script-library-editor"
          />
        </Form.Item>
        <Form.Item name="description" label="描述">
          <Input.TextArea rows={2} placeholder="脚本用途说明" maxLength={300} showCount />
        </Form.Item>
      </Form>
    </Modal>
  );
}
