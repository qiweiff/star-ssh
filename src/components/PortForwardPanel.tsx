import { localizeMessage, tr } from "../i18n";
import { useCallback, useId, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { App as AntApp, Button, Form, Input, Select, Space, Table, Tag, Typography } from "antd";
import { Plus, RefreshCw } from "lucide-react";
import { usePanelData } from "../hooks/usePanelData";
import { McpForwardTag } from "./McpForwardTag";
import { PanelData } from "./PanelData";
import type { PortForwardEntry, PortForwardRule } from "../types";

const forwardModes = {
  get local() { return tr("本地监听（-L）"); },
  get remote() { return tr("服务器监听（-R）"); },
};
const forwardModeOptions = () => Object.entries(forwardModes).map(([value, label]) => ({ value, label }));

const forwardRuleColumns = [
  {
    get title() { return tr("转发方式"); },
    dataIndex: "forwardType",
    width: 152,
    render: (mode: PortForwardEntry["forwardType"], rule: PortForwardRule) =>
      rule.enabled && rule.mcpManaged ? (
        <Space orientation="vertical" size={2}>
          {forwardModes[mode]}
          <McpForwardTag />
        </Space>
      ) : forwardModes[mode],
  },
  {
    get title() { return tr("监听地址"); },
    dataIndex: "listenAddr",
    render: (address: string) => <Typography.Text ellipsis={{ tooltip: address }}>{address || "—"}</Typography.Text>,
  },
  {
    get title() { return tr("目标地址"); },
    dataIndex: "targetAddr",
    render: (address: string) => <Typography.Text ellipsis={{ tooltip: address }}>{address || "—"}</Typography.Text>,
  },
];

export function PortForwardPanel({ sessionId }: { sessionId: string }) {
  const { message } = AntApp.useApp();
  const [adding, setAdding] = useState(false);
  const [pending, setPending] = useState<string>();
  const changing = useRef(false);
  const [form] = Form.useForm<PortForwardEntry>();
  const formId = useId();
  const remote = Form.useWatch("forwardType", form) === "remote";
  const listenLabel = remote ? tr("服务器监听地址") : tr("本地监听地址");
  const targetLabel = remote ? tr("本地目标地址") : tr("服务器目标地址");

  const readForwards = useCallback(() =>
    invoke<PortForwardRule[]>("list_ssh_port_forwards", { sessionId }),
  [sessionId]);
  const state = usePanelData(sessionId, readForwards, { pollMs: 3000 });
  const forwards = state.data ?? [];

  async function changeForward(action: string, command: string, args: Record<string, unknown>) {
    if (changing.current) return false;
    changing.current = true;
    setPending(action);
    try {
      await invoke(command, { sessionId, ...args });
      return true;
    } catch (e) {
      message.error(localizeMessage(String(e)));
      return false;
    } finally {
      await state.refresh();
      changing.current = false;
      setPending(undefined);
    }
  }

  async function createForward(request: PortForwardEntry) {
    if (await changeForward("create", "create_ssh_port_forward", { request })) {
      form.resetFields();
      setAdding(false);
    }
  }

  const columns = [
    {
      title: tr("状态"),
      dataIndex: "enabled",
      width: 100,
      render: (enabled: boolean) => (
        <Tag color={enabled ? "success" : undefined}>{enabled ? tr("已开启") : tr("已关闭")}</Tag>
      ),
    },
    ...forwardRuleColumns,
    {
      title: tr("操作"),
      key: "actions",
      width: 166,
      render: (_: unknown, { id, enabled }: PortForwardRule) => (
        <Space size={4} wrap>
          <Button
            size="small"
            type={enabled ? "default" : "primary"}
            loading={pending === `toggle:${id}`}
            disabled={pending !== undefined}
            onClick={() => void changeForward(`toggle:${id}`, "set_ssh_port_forward_enabled", { id, enabled: !enabled })}
          >
            {enabled ? tr("停用") : tr("启用")}
          </Button>
          <Button
            size="small"
            danger
            loading={pending === `delete:${id}`}
            disabled={pending !== undefined}
            onClick={() => void changeForward(`delete:${id}`, "delete_ssh_port_forward", { id })}
          >
            {tr("删除")}
          </Button>
        </Space>
      ),
    },
  ];

  return (
    <div className="workspace-panel workspace-panel-framed port-forward-panel">
      <div className="port-forward-toolbar">
        <Typography.Text strong>{tr("端口转发")}</Typography.Text>
        <Space>
          <Button
            size="small"
            aria-label={tr("刷新端口转发")}
            icon={<RefreshCw size={14} />}
            loading={state.loading}
            onClick={() => void state.refresh()}
          />
          {!adding && (
            <Button size="small" type="primary" icon={<Plus size={14} />} onClick={() => setAdding(true)}>
              {tr("添加")}
            </Button>
          )}
        </Space>
      </div>

      {adding && (
        <Form
          form={form}
          name={formId}
          layout="vertical"
          size="small"
          className="port-forward-add-form"
          initialValues={{ forwardType: "local" }}
          disabled={pending === "create"}
          onFinish={(values) => void createForward(values)}
        >
          <Form.Item name="forwardType" label={tr("转发方式")}>
            <Select options={forwardModeOptions()} />
          </Form.Item>
          <Form.Item
            name="listenAddr"
            label={listenLabel}
            rules={[{ required: true, whitespace: true, message: tr("请输入监听地址") }]}
          >
            <Input
              placeholder="127.0.0.1:8080"
            />
          </Form.Item>
          <Form.Item
            name="targetAddr"
            label={targetLabel}
            rules={[{ required: true, whitespace: true, message: tr("请输入目标地址") }]}
          >
            <Input
              placeholder={remote ? "127.0.0.1:3000" : "10.0.0.1:80"}
            />
          </Form.Item>
          <Form.Item>
            <Space>
              <Button type="primary" htmlType="submit" loading={pending === "create"} disabled={pending !== undefined}>
                {tr("添加并开启")}
              </Button>
              <Button onClick={() => setAdding(false)}>{tr("取消")}</Button>
            </Space>
          </Form.Item>
        </Form>
      )}

      <PanelData state={state} label={tr("正在读取端口转发")} skeletonColumns={columns} empty={forwards.length ? undefined : tr("无端口转发")}>
        <Table<PortForwardRule>
          className="port-forward-table"
          dataSource={forwards}
          columns={columns}
          rowKey="id"
          size="small"
          pagination={false}
          scroll={{ x: 660, y: "calc(100vh - 280px)" }}
        />
      </PanelData>
    </div>
  );
}
