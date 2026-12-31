import { useCallback, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { usePanelData } from "../hooks/usePanelData";
import { PanelData } from "./PanelData";
import { App as AntApp, Button, Input, Space, Typography } from "antd";
import { FileText, RefreshCw, RotateCw } from "lucide-react";
import type { ConnectionPayload, RemoteEnvironmentVariable, RemoteFileEntry } from "../types";

type EnvironmentManagerPanelProps = {
  connection: ConnectionPayload;
  onOpenFile: (file: RemoteFileEntry) => void;
  onReloadEnvironment: () => Promise<void> | void;
};

type EnvFilePreset = {
  name: string;
  path: string;
  scope: string;
};

const ENV_FILE_PRESETS: EnvFilePreset[] = [
  { name: "/etc/environment", path: "/etc/environment", scope: "系统变量" },
  { name: "/etc/profile", path: "/etc/profile", scope: "登录 shell" },
  { name: "~/.profile", path: "./.profile", scope: "POSIX 用户配置" },
  { name: "~/.bashrc", path: "./.bashrc", scope: "Bash 交互配置" },
  { name: "~/.bash_profile", path: "./.bash_profile", scope: "Bash 登录配置" },
  { name: "~/.zshenv", path: "./.zshenv", scope: "Zsh 全局用户配置" },
  { name: "~/.zshrc", path: "./.zshrc", scope: "Zsh 交互配置" },
  { name: "~/.config/fish/config.fish", path: ".config/fish/config.fish", scope: "Fish 配置" },
  { name: "/etc/default/locale", path: "/etc/default/locale", scope: "Debian/Ubuntu locale" },
  { name: "/etc/sysconfig/i18n", path: "/etc/sysconfig/i18n", scope: "RHEL/CentOS locale" },
];

export function EnvironmentManagerPanel({
  connection,
  onOpenFile,
  onReloadEnvironment,
}: EnvironmentManagerPanelProps) {
  const { message } = AntApp.useApp();
  const [keyword, setKeyword] = useState("");

  const readVariables = useCallback(() =>
    invoke<RemoteEnvironmentVariable[]>("list_remote_environment", { request: { connection } }),
  [connection]);
  const state = usePanelData(connection, readVariables);
  const variables = state.data;

  const filteredVariables = useMemo(() => {
    const value = keyword.trim().toLowerCase();
    if (!value) {
      return variables ?? [];
    }
    return (variables ?? []).filter(
      (item) =>
        item.key.toLowerCase().includes(value) ||
        item.value.toLowerCase().includes(value),
    );
  }, [keyword, variables]);

  return (
    <section className="workspace-panel environment-manager-panel">
      <div className="environment-manager-toolbar">
        <div className="environment-manager-title">
          <Typography.Text strong>环境变量</Typography.Text>
          {variables && <Typography.Text type="secondary">{variables.length} 个当前变量</Typography.Text>}
        </div>
        <Space.Compact size="small">
          <Button
            icon={<RotateCw size={14} />}
            loading={state.loading}
            onClick={() => void state.refresh()}
          />
          <Button
            icon={<RefreshCw size={14} />}
            onClick={async () => {
              await onReloadEnvironment();
              message.success("已向当前终端发送重新加载命令");
            }}
          >
            重新加载
          </Button>
        </Space.Compact>
      </div>
      <div className="environment-manager-body">
        <div className="environment-current-section">
          <div className="environment-section-header">
            <Typography.Text strong>当前环境</Typography.Text>
            <Input.Search
              allowClear
              size="small"
              placeholder="搜索变量"
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
            />
          </div>
          <PanelData state={state} label="正在读取环境变量" layout="list" empty={filteredVariables.length ? undefined : keyword.trim() ? "没有匹配的变量" : "暂无环境变量"}>
            <div className="environment-variable-list">
              {filteredVariables.map((item) => (
                <div className="environment-variable-item" key={item.key}>
                  <Typography.Text className="environment-variable-key">
                    {item.key}
                  </Typography.Text>
                  <Typography.Text className="environment-variable-value" copyable ellipsis>
                    {item.value || "-"}
                  </Typography.Text>
                </div>
              ))}
            </div>
          </PanelData>
        </div>
        <div className="environment-files-section">
          <div className="environment-section-header">
            <Typography.Text strong>配置文件</Typography.Text>
          </div>
          <div className="environment-file-list">
            {ENV_FILE_PRESETS.map((preset) => (
              <button
                className="environment-file-item"
                key={preset.path}
                type="button"
                onClick={() => onOpenFile(toRemoteEnvFile(preset))}
              >
                <FileText size={16} />
                <span>
                  <Typography.Text>{preset.name}</Typography.Text>
                  <Typography.Text type="secondary">{preset.scope}</Typography.Text>
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="environment-manager-footer">
        <Space size={6} wrap>
          <Typography.Text type="secondary">重新加载会 source 当前 shell 可用的 profile、bash 或 zsh 配置。</Typography.Text>
        </Space>
      </div>
    </section>
  );
}

function toRemoteEnvFile(preset: EnvFilePreset): RemoteFileEntry {
  return {
    name: preset.name.slice(preset.name.lastIndexOf("/") + 1),
    path: preset.path,
    kind: "file",
    size: 0,
    permissions: "",
  };
}
