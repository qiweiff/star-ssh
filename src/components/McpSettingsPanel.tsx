import { tr } from "../i18n";
import { PanelData, PanelLoading } from "./PanelData";
import { usePanelData } from "../hooks/usePanelData";
import { useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  App as AntApp,
  Alert,
  Button,
  Empty,
  Input,
  Segmented,
  Select,
  Typography,
} from "antd";
import {
  Clipboard,
  KeyRound,
  MessageSquareText, History,
  Monitor,
  Plus,
  TerminalSquare,
} from "lucide-react";
import type { SavedConnection } from "../types";
import type { AiConnectionIdsController } from "../hooks/useAiConnectionIds";
import { copyTextToClipboard } from "../utils/clipboard";
import { connectionGroupLabel, formatConnectionTarget } from "../utils/connections";
import { ScopedModal as Modal } from "../utils/tabScopedModal";
import { AiConnectionIdCard } from "./AiConnectionIdCard";
import { ManagementTasks } from "./McpManagement";
import { McpLocalIdPanel } from "./McpLocalIdPanel";
import { McpGroupNotice } from "./McpGroupNotice";
import { PanelTabs } from "./PanelTabs";
import { SettingsPage } from "./connection-manager/SettingsLayout";

type McpSettingsPanelProps = {
  active: boolean;
  account?: string;
  refreshKey?: number;
  savedConnections: SavedConnection[];
  groupNames: string[];
  connectionIds: AiConnectionIdsController;
};

const wslMcpComment =
  () => tr("// 这是 star ssh 的 MCP 服务需要的配置\n// 如果是 WSL 环境，需要将 command 的 Windows 路径改为 /mnt/c/...；--data-dir 后的 Windows 路径保持不变。");

export function McpSettingsPanel({ active, account, refreshKey, savedConnections, groupNames, connectionIds: controller }: McpSettingsPanelProps) {
  const { message } = AntApp.useApp();
  const [tab, setTab] = useState("config");
  const config = usePanelData(active ? "mcp" : undefined, () => invoke<string>("get_ai_mcp_config"));
  const mcpConfig = config.data;
  const [createOpen, setCreateOpen] = useState(false);
  const [createScope, setCreateScope] = useState<"server" | "group">("server");
  const [createTarget, setCreateTarget] = useState<string>();
  const [preset, setPreset] = useState<"inspect" | "operate" | "full" | "ssh">("inspect");
  const [createLabel, setCreateLabel] = useState("");
  const { items: connectionIds, creating } = controller;

  const savedConnectionMap = useMemo(
    () => new Map(savedConnections.map((connection) => [connection.id, connection])),
    [savedConnections],
  );
  const enabledIdCount = connectionIds.filter((item) => item.enabled).length;
  const hasTarget = createTarget !== undefined && (createScope === "group"
    ? groupNames.includes(createTarget)
    : savedConnectionMap.has(createTarget));
  const mcpConfigForCopy = mcpConfig ? `${wslMcpComment()}\n${mcpConfig}` : "";

  async function createId() {
    if (!hasTarget) return;
    const created = createScope === "group"
      ? await controller.createGroup(createTarget, createLabel, preset)
      : await controller.create(createTarget, createLabel, preset);
    if (created) {
      setCreateOpen(false);
      setCreateTarget(undefined);
      setCreateLabel("");
    }
  }

  const stats = (
    <div className="mcp-overview-stats">
      <McpStat icon={<TerminalSquare size={16} />} value="9" label={tr("MCP 工具")} />
      <McpStat icon={<KeyRound size={16} />} value={String(enabledIdCount)} label={tr("可用连接 ID")} />
    </div>
  );

  return (
    <SettingsPage section="mcp" actions={stats}>
        <PanelTabs
          activeKey={tab}
          onChange={setTab}
          items={[
            {
              key: "config",
              label: (
                <span className="mcp-tab-label">
                  <Clipboard size={14} />
                  {tr("MCP 配置")}
                </span>
              ),
              children: (
                <section className="mcp-settings-card">
          <div className="mcp-card-header">
            <div>
              <Typography.Title level={5}>{tr("MCP 配置")}</Typography.Title>
              <Typography.Text type="secondary">{tr("复制后添加到支持 stdio MCP 的客户端。")}</Typography.Text>
            </div>
            <Button
              icon={<Clipboard size={14} />}
              disabled={!mcpConfig}
              onClick={() =>
                void copyTextToClipboard(mcpConfigForCopy).then(() =>
                  message.success(tr("MCP 配置已复制")),
                )
              }
            >
              {tr("复制配置")}
            </Button>
          </div>
                  <PanelData state={config} layout="editor" label={tr("正在读取 MCP 配置")}>
                    <pre className="mcp-config-code">{mcpConfigForCopy}</pre>
                  </PanelData>
                </section>
              ),
            },
            {
              key: "ids",
              label: (
                <span className="mcp-tab-label">
                  <KeyRound size={14} />
                  {tr("连接 ID")}
                  <span className="mcp-tab-count">{connectionIds.length}</span>
                </span>
              ),
              children: (
                <>
                  <McpPromptGuide />
                  <section className="mcp-settings-card">
                    <div className="mcp-card-header">
                      <div>
                        <Typography.Title level={5}>{tr("AI 连接 ID")}</Typography.Title>
                        <Typography.Text type="secondary">
                          {tr("连接 ID 随账号同步。新设备需手动授权，关闭开关只停用本机。")}
                        </Typography.Text>
                      </div>
                      <Button type="primary" icon={<Plus size={14} />}
                        disabled={controller.loading || Boolean(controller.error) || (savedConnections.length === 0 && groupNames.length === 0)}
                        onClick={() => {
                          setCreateScope(savedConnections.length > 0 ? "server" : "group");
                          setCreateTarget(undefined);
                          setPreset("inspect");
                          setCreateOpen(true);
                        }}>
                        {tr("生成 ID")}
                      </Button>
                    </div>

                    {controller.error ? (
                      <Alert type="error" showIcon title={tr("加载 MCP 连接 ID 失败")} description={controller.error}
                        action={<Button size="small" onClick={() => void controller.refresh()}>{tr("重试")}</Button>} />
                    ) : controller.loading && !connectionIds.length ? (
                      <PanelLoading layout="cards" label={tr("正在读取连接 ID")} />
                    ) : connectionIds.length === 0 ? (
                      <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={tr("尚未生成 AI 连接 ID")} />
                    ) : (
                      <div className="mcp-id-grid">
                        {connectionIds.map((item) => (
                          <AiConnectionIdCard key={item.id} item={item}
                            connection={savedConnectionMap.get(item.connectionId)} controller={controller} />
                        ))}
                      </div>
                    )}
                  </section>
                </>
              ),
            },
            {
              key: "local",
              label: <span className="mcp-tab-label"><Monitor size={14} />{tr("本机管理")}</span>,
              children: <McpLocalIdPanel key={account ?? "local"} active={active && tab === "local"} refreshKey={refreshKey} />,
            },
            {
              key: "tasks",
              label: <span className="mcp-tab-label"><History size={14} />{tr("操作记录")}</span>,
              children: <ManagementTasks key={account ?? "local"} active={active && tab === "tasks"} />,
            },
          ]}
        />

      <Modal
        title={tr("生成 AI 连接 ID")}
        open={createOpen}
        okText={tr("生成")}
        cancelText={tr("取消")}
        confirmLoading={creating}
        okButtonProps={{ disabled: !hasTarget || controller.loading || Boolean(controller.error) }}
        onOk={() => void createId()}
        onCancel={() => setCreateOpen(false)}
      >
        <div className="mcp-create-id-form">
          <Segmented<"server" | "group">
            aria-label={tr("授权范围")}
            value={createScope}
            disabled={creating}
            options={[
              { value: "server", label: tr("单台服务器"), disabled: savedConnections.length === 0 },
              { value: "group", label: tr("分组"), disabled: groupNames.length === 0 },
            ]}
            onChange={(scope) => {
              setCreateScope(scope);
              setCreateTarget(undefined);
            }}
          />
          <label>
            <span>{createScope === "group" ? tr("分组") : tr("已保存连接")}</span>
            <Select
              showSearch
              value={createTarget}
              disabled={creating}
              placeholder={createScope === "group" ? tr("选择分组") : tr("选择服务器")}
              optionFilterProp="label"
              options={createScope === "group"
                ? groupNames.map((group) => ({ value: group, label: connectionGroupLabel(group) }))
                : savedConnections.map((connection) => ({
                    value: connection.id,
                    label: `${connection.name} · ${formatConnectionTarget(connection)}`,
                  }))}
              onChange={setCreateTarget}
            />
          </label>
          {createScope === "group" && <McpGroupNotice group={createTarget} />}
          <label>
            <span>{tr("服务器权限")}</span>
            <Select value={preset} onChange={setPreset} options={[
              { value: "inspect", label: tr("只读巡检 · 仅查看状态和摘要") },
              { value: "operate", label: tr("日常运维 · 允许巡检和日常启停") },
              { value: "full", label: tr("完整管理 · 敏感操作需在本机核对") },
              { value: "ssh", label: tr("原始 SSH / SFTP · 允许直接执行命令和读写文件") },
            ]} />
          </label>
          <label>
            <span>{tr("显示名称")}</span>
            <Input
              name="mcp-connection-label"
              autoComplete="off"
              value={createLabel}
              placeholder={createScope === "group" ? tr("留空时使用分组名称") : tr("留空时使用连接名称")}
              onChange={(event) => setCreateLabel(event.target.value)}
            />
          </label>
        </div>
      </Modal>
    </SettingsPage>
  );
}

function McpPromptGuide() {
  return (
    <section className="mcp-settings-card mcp-prompt-guide">
      <div className="mcp-prompt-intro">
        <h2><MessageSquareText size={16} aria-hidden="true" />{tr("提示词示例")}</h2>
        <span>{tr("在你信任的 AI 客户端中接入 StarSSH MCP，然后粘贴下方的可用 ID，空一格再输入问题。")}</span>
      </div>
      <p><code>{tr("<连接 ID>")}</code> {tr("告诉我服务器的磁盘剩余空间。")}</p>
      <p>{tr("在连接卡片的「管理权限」中选择可用操作。需要确认的变更会出现在「操作记录」中。")}</p>
      <p><code>{tr("<分组 ID>")}</code> {tr("列出这个分组里每台服务器的名称和备注。")}</p>
    </section>
  );
}

function McpStat({ icon, value, label }: { icon: React.ReactNode; value: string; label: string }) {
  return (
    <div className="mcp-stat">
      <span className="mcp-stat-icon">{icon}</span>
      <span className="mcp-stat-label">{label}</span>
      <span className="mcp-stat-value">{value}</span>
    </div>
  );
}
