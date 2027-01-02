import { errorText } from "../utils/errors";
import { localizeMessage, tr } from "../i18n";
import { App as AntApp, Button, Switch, Tag, Tooltip, Typography } from "antd";
import { AccessButton, accessLabel } from "./McpManagement";
import { Clipboard, Folder, Server, Trash2 } from "lucide-react";
import type { AiConnectionIdRecord, SavedConnection } from "../types";
import type { AiConnectionIdsController } from "../hooks/useAiConnectionIds";
import { copyTextToClipboard } from "../utils/clipboard";
import { aiConnectionLabel, connectionGroupLabel, formatConnectionTarget } from "../utils/connections";

export function AiConnectionIdCard({
  item,
  connection,
  controller,
}: {
  item: AiConnectionIdRecord;
  connection?: SavedConnection;
  controller: AiConnectionIdsController;
}) {
  const { message } = AntApp.useApp();
  const busy = controller.busyIds.has(item.id);
  const { group } = item;
  const isGroup = group !== undefined;
  const target = isGroup
    ? tr("分组 · {0}", connectionGroupLabel(group))
    : connection ? formatConnectionTarget(connection) : tr("原连接已不存在");

  async function copyId() {
    try {
      await copyTextToClipboard(item.id);
      message.success(tr("ID 已复制"));
    } catch (error) {
      message.error(localizeMessage(errorText(error)));
    }
  }

  return (
    <article className={`mcp-id-card${item.enabled ? "" : " is-disabled"}`}>
      <div className="mcp-id-card-main">
        <div className="mcp-id-icon">{isGroup ? <Folder size={17} /> : <Server size={17} />}</div>
        <div className="mcp-id-copy">
          <div className="mcp-id-title-row">
            <Typography.Text strong ellipsis={{ tooltip: true }}>{aiConnectionLabel(item)}</Typography.Text>
            <Tag color={item.enabled ? "success" : "default"}>
              {item.enabled ? tr("本机可用") : tr("本机未授权")}
            </Tag>
          </div>
          <Typography.Text type="secondary" ellipsis={{ tooltip: true }}>
            {target} · {accessLabel(item.management)}
          </Typography.Text>
        </div>
      </div>
      <div className="mcp-id-value">
        <Tooltip title={item.id}><code>{item.id}</code></Tooltip>
        <Tooltip title={tr("复制 ID")}>
          <Button type="text" size="small" aria-label={tr("复制 ID {0}", item.id)}
            icon={<Clipboard size={13} />} onClick={() => void copyId()} />
        </Tooltip>
      </div>
      <div className="mcp-id-actions">
        <span>{tr("允许本机使用")}</span>
        <Switch size="small" checked={item.enabled} loading={busy}
          disabled={controller.loading || Boolean(controller.error) || (!item.enabled && !isGroup && !connection)}
          aria-label={tr("允许本机使用 {0}", item.id)}
          onChange={(enabled) => enabled ? controller.confirmEnable(item, connection) : void controller.setEnabled(item, false)} />
        <AccessButton item={item} refresh={controller.refresh} disabled={busy || controller.loading} />
        <Tooltip title={tr("从所有设备删除 ID")}>
          <Button danger type="text" size="small" aria-label={tr("从所有设备删除 ID {0}", item.id)}
            icon={<Trash2 size={14} />} disabled={busy || controller.loading || Boolean(controller.error)}
            onClick={() => controller.confirmDelete(item)} />
        </Tooltip>
      </div>
    </article>
  );
}
