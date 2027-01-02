import { errorText } from "../utils/errors";
import { localizeMessage, tr, trNode } from "../i18n";
import { useEffect, useMemo, useState, type MouseEvent } from "react";
import {
  App as AntApp,
  Button,
  Form,
  type FormInstance,
  Input,
  Popconfirm,
  Space,
  Table,
  Tooltip,
  Typography,
  type TableProps,
} from "antd";
import { ScopedModal as Modal } from "../utils/tabScopedModal";
import { ClipboardPenLine, GripVertical, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useMouseDrag } from "../hooks/useMouseDrag";
import { mouseDropTarget, reorderIds } from "../utils/dragDrop";
import { orderScripts } from "../utils/scriptLibrary";
import type { PanelDataStatus } from "../hooks/usePanelData";
import { PanelData } from "./PanelData";
import { SettingsPage } from "./connection-manager/SettingsLayout";
import type { ScriptLibraryItem } from "../types";

type ScriptLibraryPanelProps = {
  state: PanelDataStatus<ScriptLibraryItem[]>;
  saving?: boolean;
  onSaveScripts?: (scripts: ScriptLibraryItem[]) => void | Promise<void>;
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
  saving = false,
  onSaveScripts,
}: ScriptLibraryPanelProps) {
  const { message } = AntApp.useApp();
  const [form] = Form.useForm<ScriptFormValues>();
  const [editingScript, setEditingScript] = useState<ScriptLibraryItem | null>(null);
  const [modalOpen, setModalOpen] = useState(false);

  const sortedScripts = useMemo(() => orderScripts(state.data), [state.data]);

  const canEdit = state.loaded && !state.loading && !saving && Boolean(onSaveScripts);
  const canMove = canEdit && !modalOpen && sortedScripts.length > 1;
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
      message.error(localizeMessage(errorText(error)));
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
      name: stale ? tr("{0}（草稿副本）", values.name.trim()) : values.name.trim(),
      content: values.content,
      description: values.description?.trim() || "",
      sortOrder: current && !stale ? current.sortOrder : (sortedScripts[sortedScripts.length - 1]?.sortOrder ?? -1) + 1,
      createdAt: editingScript?.createdAt ?? now,
      updatedAt: now,
    };
    const nextScripts = editingScript && !stale
      ? sortedScripts.map((script) => (script.id === editingScript.id ? nextScript : script))
      : [...sortedScripts, nextScript];

    try { await onSaveScripts(nextScripts); } catch (error) { message.error(localizeMessage(errorText(error))); return; }
    setModalOpen(false);
    message.success(stale ? tr("原脚本已变更，草稿已保存为副本") : editingScript ? tr("脚本已更新") : tr("脚本已添加"));
  }

  async function deleteScript(id: string) {
    if (!onSaveScripts) {
      return;
    }
    try {
      await onSaveScripts(sortedScripts.filter((script) => script.id !== id));
      message.success(tr("脚本已删除"));
    } catch (error) {
      message.error(localizeMessage(errorText(error)));
    }
  }

  const columns: TableProps<ScriptLibraryItem>["columns"] = [
    {
      key: "move",
      width: 40,
      align: "center",
      render: (_, record, index) => (
        <Tooltip title={tr("拖动排序，也可按 ↑ ↓ 调整位置")} open={drag ? false : undefined}>
          <Button
            type="text"
            size="small"
            className="script-drag-handle"
            icon={<GripVertical size={16} aria-hidden="true" />}
            aria-label={tr("调整「{0}」的顺序", record.name)}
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
      title: tr("名称"),
      dataIndex: "name",
      width: "20%",
      render: (value) => <Typography.Text strong>{value}</Typography.Text>,
    },
    {
      title: tr("脚本内容"),
      dataIndex: "content",
      render: (value: string) => (
        <Typography.Paragraph code ellipsis={{ rows: 2 }} className="script-library-code-preview">
          {value}
        </Typography.Paragraph>
      ),
    },
    {
      title: tr("描述"),
      dataIndex: "description",
      width: "24%",
      render: (value?: string) => value ? <Typography.Text ellipsis={{ tooltip: true }}>{value}</Typography.Text> : "-",
    },
    {
      title: tr("操作"),
      width: 88,
      align: "center",
      fixed: "right",
      render: (_, record) => (
        <Space size={6}>
          <Tooltip title={tr("编辑")}>
            <Button
              size="small"
              aria-label={tr("编辑脚本")}
              disabled={!canEdit}
              icon={<ClipboardPenLine size={14} />}
              onClick={() => openEditModal(record)}
            />
          </Tooltip>
          <Popconfirm
            title={tr("删除脚本")}
            description={tr("确认删除「{0}」？", record.name)}
            okText={tr("删除")}
            cancelText={tr("取消")}
            onConfirm={() => void deleteScript(record.id)}
          >
            <Tooltip title={tr("删除")}>
              <Button size="small" danger disabled={!canEdit} aria-label={tr("删除脚本")} icon={<Trash2 size={14} />} />
            </Tooltip>
          </Popconfirm>
        </Space>
      ),
    },
  ];

  const managerActions = (
    <Space>
      <Button icon={<RefreshCw size={14} />} loading={state.loading} disabled={saving} onClick={() => void state.refresh()}>
        {tr("刷新")}
      </Button>
      <Button type="primary" icon={<Plus size={14} />} disabled={!canEdit} onClick={openCreateModal}>
        {tr("添加脚本")}
      </Button>
    </Space>
  );

  return (
    <SettingsPage
      section="scripts"
      help={<ScriptLibraryHelp />}
      actions={managerActions}
      bodyClassName="script-library-manager"
    >
      <PanelData state={state} label={tr("正在读取脚本库")} skeletonColumns={columns} empty={sortedScripts.length ? undefined : tr("暂无脚本")}>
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

function ScriptLibraryHelp() {
  return (
    <div className="script-library-help">
      {trNode("保存常用命令，下次就不用重复输入。比如，把 {0} 存为脚本，就能一键查看磁盘空间。", <code>df -h</code>)}
      <ol>
        <li>{trNode("在目标终端右上角点击{0}，选择脚本并核对下方的服务器和终端。", <strong>{tr("「脚本库」")}</strong>)}</li>
        <li>{trNode("{0}只填好命令。多行脚本和控制键会先放入本地草稿。", <strong>{tr("「填入」")}</strong>)}</li>
        <li>{trNode("{0}会逐行发送命令。点浮窗里的设置按钮，可以把常用脚本排在前面。", <strong>{tr("「执行」")}</strong>)}</li>
      </ol>
    </div>
  );
}

function ScriptFormatNote() {
  return (
    <div className="script-format-note">
      <Typography.Text strong>{tr("格式说明")}</Typography.Text>
      <Typography.Text type="secondary">
        {trNode("命令按行发送。要发送控制键，请让 {0}、{1} 或 {2} 单独占一行。",
          <Typography.Text code>^C</Typography.Text>, <Typography.Text code>^D</Typography.Text>, <Typography.Text code>^Z</Typography.Text>)}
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
      title={editing ? tr("编辑脚本") : tr("添加脚本")}
      open={open}
      onOk={onSave}
      onCancel={onCancel}
      okText={tr("保存")}
      cancelText={tr("取消")}
      confirmLoading={saving}
      width={660}
      destroyOnHidden
    >
      <Form form={form} layout="vertical" autoComplete="off">
        <Form.Item name="name" label={tr("脚本名称")} rules={[{ required: true, message: tr("请输入脚本名称") }]}>
          <Input placeholder={tr("例如：重启服务")} maxLength={80} />
        </Form.Item>
        <Form.Item
          name="content"
          label={tr("脚本内容")}
          rules={[{ required: true, message: tr("请输入脚本内容") }]}
          extra={tr("每一行都会追加回车发送。")}
        >
          <Input.TextArea
            rows={8}
            placeholder={"tmux a\n^C\nnpm run start"}
            className="script-library-editor"
          />
        </Form.Item>
        <Form.Item name="description" label={tr("描述")}>
          <Input.TextArea rows={2} placeholder={tr("脚本用途说明")} maxLength={300} showCount />
        </Form.Item>
      </Form>
    </Modal>
  );
}
