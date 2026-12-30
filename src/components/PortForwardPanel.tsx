import { useCallback, useId, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { App as AntApp, Button, Form, Input, Select, Space, Table, Tag, Typography } from "antd";
import { Plus, RefreshCw } from "lucide-react";
import { usePanelData } from "../hooks/usePanelData";
import { PanelData } from "./PanelData";
import type { PortForwardEntry, PortForwardRule } from "../types";

const forwardModes = {
  local: "本地监听（-L）",
  remote: "服务器监听（-R）",
};
const forwardModeOptions = Object.entries(forwardModes).map(([value, label]) => ({ value, label }));

const forwardRuleColumns = [
  {
    title: "转发方式",
    dataIndex: "forwardType",
    width: 128,
    render: (mode: PortForwardEntry["forwardType"]) => forwardModes[mode],
  },
  {
    title: "监听地址",
    dataIndex: "listenAddr",
    ellipsis: true,
    render: (address: string) => address || "—",
  },
  {
    title: "目标地址",
    dataIndex: "targetAddr",
    ellipsis: true,
    render: (address: string) => address || "—",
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
  const listenLabel = remote ? "服务器监听地址" : "本地监听地址";
  const targetLabel = remote ? "本地目标地址" : "服务器目标地址";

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
      message.error(String(e));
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
      title: "状态",
      dataIndex: "enabled",
      width: 84,
      render: (enabled: boolean) => (
        <Tag color={enabled ? "success" : undefined}>{enabled ? "已开启" : "已关闭"}</Tag>
      ),
    },
    ...forwardRuleColumns,
    {
      title: "操作",
      key: "actions",
      width: 122,
      render: (_: unknown, { id, enabled }: PortForwardRule) => (
        <Space size={4}>
          <Button
            size="small"
            type={enabled ? "default" : "primary"}
            loading={pending === `toggle:${id}`}
            disabled={pending !== undefined}
            onClick={() => void changeForward(`toggle:${id}`, "set_ssh_port_forward_enabled", { id, enabled: !enabled })}
          >
            {enabled ? "关闭" : "开启"}
          </Button>
          <Button
            size="small"
            danger
            loading={pending === `delete:${id}`}
            disabled={pending !== undefined}
            onClick={() => void changeForward(`delete:${id}`, "delete_ssh_port_forward", { id })}
          >
            删除
          </Button>
        </Space>
      ),
    },
  ];

  return (
    <div className="workspace-panel workspace-panel-framed port-forward-panel">
      <div className="port-forward-toolbar">
        <Typography.Text strong>端口转发</Typography.Text>
        <Space>
          <Button
            size="small"
            aria-label="刷新端口转发"
            icon={<RefreshCw size={14} />}
            loading={state.loading}
            onClick={() => void state.refresh()}
          />
          {!adding && (
            <Button size="small" type="primary" icon={<Plus size={14} />} onClick={() => setAdding(true)}>
              添加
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
          <Form.Item name="forwardType" label="转发方式">
            <Select options={forwardModeOptions} />
          </Form.Item>
          <Form.Item
            name="listenAddr"
            label={listenLabel}
            rules={[{ required: true, whitespace: true, message: "请输入监听地址" }]}
          >
            <Input
              placeholder="127.0.0.1:8080"
            />
          </Form.Item>
          <Form.Item
            name="targetAddr"
            label={targetLabel}
            rules={[{ required: true, whitespace: true, message: "请输入目标地址" }]}
          >
            <Input
              placeholder={remote ? "127.0.0.1:3000" : "10.0.0.1:80"}
            />
          </Form.Item>
          <Form.Item>
            <Space>
              <Button type="primary" htmlType="submit" loading={pending === "create"} disabled={pending !== undefined}>
                添加并开启
              </Button>
              <Button onClick={() => setAdding(false)}>取消</Button>
            </Space>
          </Form.Item>
        </Form>
      )}

      <PanelData state={state} label="正在读取端口转发" skeletonColumns={columns} empty={forwards.length ? undefined : "无端口转发"}>
        <Table<PortForwardRule>
          className="port-forward-table"
          dataSource={forwards}
          columns={columns}
          rowKey="id"
          size="small"
          pagination={false}
          scroll={{ y: "calc(100vh - 280px)" }}
        />
      </PanelData>
    </div>
  );
}
