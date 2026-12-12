import { useEffect, useMemo, useState } from "react";
import {
  App as AntApp,
  Button,
  Form,
  type FormInstance,
  Input,
  InputNumber,
  List,
  Popconfirm,
  Space,
  Table,
  Tooltip,
  Typography,
  type TableProps,
} from "antd";
import { ScopedModal as Modal } from "../utils/tabScopedModal";
import { ClipboardPenLine, Play, Plus, RefreshCw, Settings, Trash2 } from "lucide-react";
import type { DockSide } from "../utils/workspaceTabs";
import type { PanelDataStatus } from "../hooks/usePanelData";
import { PanelData } from "./PanelData";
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
  sortOrder?: number;
};

function scriptFields({ name, content, description, sortOrder }: ScriptLibraryItem): ScriptFormValues {
  return { name, content, description, sortOrder };
}

function matchesScript(values: ScriptFormValues, script: ScriptLibraryItem) {
  return values.name === script.name && values.content === script.content &&
    (values.description ?? "") === script.description && (values.sortOrder ?? 0) === script.sortOrder;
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
    form.setFieldsValue({ sortOrder: 0 });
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
      sortOrder: values.sortOrder ?? 0,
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
      title: "排序",
      dataIndex: "sortOrder",
      width: 72,
    },
    {
      title: "名称",
      dataIndex: "name",
      width: 180,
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
      width: 220,
      ellipsis: true,
      render: (value?: string) => value || "-",
    },
    {
      title: "操作",
      width: 118,
      fixed: "right",
      render: (_, record) => (
        <Space size={6}>
          <Tooltip title="编辑">
            <Button
              size="small"
              aria-label="编辑脚本"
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
              <Button size="small" danger aria-label="删除脚本" icon={<Trash2 size={14} />} />
            </Tooltip>
          </Popconfirm>
        </Space>
      ),
    },
  ];

  const managerActions = (
    <Space>
      <Button icon={<RefreshCw size={14} />} loading={state.loading} onClick={() => void state.refresh()}>
        刷新
      </Button>
      <Button type="primary" icon={<Plus size={14} />} disabled={!state.loaded} onClick={openCreateModal}>
        添加脚本
      </Button>
    </Space>
  );

  if (mode === "manage") {
    return (
      <section className="script-library-manager">
        <div className="connection-manager-section-header script-library-manager-header">
          <div>
            <Typography.Title level={5}>脚本库管理</Typography.Title>
            <Typography.Text type="secondary">
              登录同步账号后，保存的脚本会自动同步到其他设备。
            </Typography.Text>
          </div>
          {managerActions}
        </div>
        <PanelData state={state} empty={sortedScripts.length ? undefined : "暂无脚本"}>
          <Table
            rowKey="id"
            size="small"
            loading={state.loading}
            columns={columns}
            dataSource={sortedScripts}
            pagination={{ pageSize: 8 }}
            scroll={{ x: 820 }}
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
      </section>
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
          {connected ? "选择脚本后会发送到当前终端。" : "连接后可使用脚本。"}
        </Typography.Text>
      </div>
      {side === "left" ? quickActions : null}
      <PanelData state={state} empty={sortedScripts.length ? undefined : "暂无脚本"}>
        <List
          className="script-library-list"
          loading={state.loading}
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
        <Form.Item name="sortOrder" label="排序">
          <InputNumber min={0} className="full-width" />
        </Form.Item>
      </Form>
    </Modal>
  );
}
