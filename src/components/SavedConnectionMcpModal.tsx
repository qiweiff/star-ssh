import { tr } from "../i18n";
import { PanelLoading } from "./Loading";
import { useState } from "react";
import { Alert, Button, Empty, Input, Typography } from "antd";
import { Plus } from "lucide-react";
import type { SavedConnection } from "../types";
import type { AiConnectionIdsController } from "../hooks/useAiConnectionIds";
import { connectionGroupLabel, formatConnectionTarget } from "../utils/connections";
import { ScopedModal as Modal } from "../utils/tabScopedModal";
import { AiConnectionIdCard } from "./AiConnectionIdCard";
import { McpGroupNotice } from "./McpGroupNotice";

type McpTarget = { connection: SavedConnection } | { group: string };

export function SavedConnectionMcpModal({ target, controller, onClose }: {
  target: McpTarget;
  controller: AiConnectionIdsController;
  onClose: () => void;
}) {
  const [label, setLabel] = useState("");
  const connection = "connection" in target ? target.connection : undefined;
  const isGroup = "group" in target;
  const ids = controller.items.filter((item) => isGroup
    ? item.group === target.group
    : item.connectionId === target.connection.id);

  async function createId() {
    const created = isGroup
      ? await controller.createGroup(target.group, label)
      : await controller.create(target.connection.id, label);
    if (created) setLabel("");
  }

  return (
    <Modal title={tr("{0} · MCP 连接 ID", isGroup ? connectionGroupLabel(target.group) : target.connection.name)} open footer={null} width={640} onCancel={onClose}>
      <div className="saved-connection-mcp">
        {connection && <Typography.Text type="secondary">{formatConnectionTarget(connection)}</Typography.Text>}
        {isGroup ? <McpGroupNotice group={target.group} /> : (
          <Typography.Text type="secondary">
            {tr("生成后可复制 ID 交给 AI 操作此服务器。停用或删除后，不能再用该 ID 发起访问。")}
          </Typography.Text>
        )}
        <Typography.Text type="secondary">{tr("连接 ID 随账号同步，授权只在本机生效。")}</Typography.Text>
        <div className="saved-connection-mcp-create">
          <Input name="mcp-connection-label" autoComplete="off" value={label}
            placeholder={isGroup ? tr("显示名称（可选，默认使用分组名称）") : tr("显示名称（可选，默认使用连接名称）")}
            disabled={controller.creating}
            onChange={(event) => setLabel(event.target.value)} onPressEnter={() => void createId()} />
          <Button type="primary" icon={<Plus size={14} />} loading={controller.creating}
            disabled={controller.loading || Boolean(controller.error)} onClick={() => void createId()}>
            {tr("生成 ID")}
          </Button>
        </div>
        {controller.error ? (
          <Alert type="error" showIcon title={tr("加载 MCP 连接 ID 失败")} description={controller.error}
            action={<Button size="small" onClick={() => void controller.refresh()}>{tr("重试")}</Button>} />
        ) : controller.loading && !ids.length ? (
          <PanelLoading layout="list" label={tr("正在读取连接 ID")} />
        ) : ids.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={isGroup ? tr("此分组尚未生成 MCP 连接 ID") : tr("此服务器尚未生成 MCP 连接 ID")} />
        ) : (
          <div className="mcp-id-grid">
            {ids.map((item) => <AiConnectionIdCard key={item.id} item={item} connection={connection} controller={controller} />)}
          </div>
        )}
      </div>
    </Modal>
  );
}
