import { tr } from "../i18n";
import { useCallback, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Button, Input, Space, Tooltip, Typography } from "antd";
import { FolderOpen, Pencil, RefreshCw } from "lucide-react";
import { usePanelData } from "../hooks/usePanelData";
import type { ConnectionPayload, RemoteDataDirInfo } from "../types";
import { PanelData } from "./PanelData";
import { RemoteDataDirModal } from "./RemoteDataDirModal";

type ServerSettingsProps = { connection: ConnectionPayload };

export function ServerSettingsPanel({ connection }: ServerSettingsProps) {
  return (
    <section className="workspace-panel server-settings-panel">
      <RemoteDataDirSettings connection={connection} />
    </section>
  );
}

function RemoteDataDirSettings({ connection }: ServerSettingsProps) {
  const [editing, setEditing] = useState(false);
  const readDirectory = useCallback(
    () => invoke<RemoteDataDirInfo>("get_remote_data_dir", { request: { connection } }),
    [connection],
  );
  const state = usePanelData(connection, readDirectory);
  const info = state.data;

  return (
    <>
      <section className="server-settings-section">
        <header>
          <Typography.Text strong>{tr("远端数据目录")}</Typography.Text>
          <Tooltip title={tr("刷新目录")}>
            <Button
              size="small"
              aria-label={tr("刷新目录")}
              icon={<RefreshCw size={14} />}
              loading={state.loading}
              onClick={() => void state.refresh()}
            />
          </Tooltip>
        </header>
        <Typography.Text type="secondary">
          {tr("此目录用于存放网站、证书和 Nginx 配置等数据。改用空目录时，StarSSH 会自动迁移现有数据。")}
        </Typography.Text>
        <PanelData state={state} label={tr("正在读取服务器设置")}>
          {info && (
            <Space.Compact className="full-width">
              <Input
                aria-label={info.configured ? tr("当前目录") : tr("建议目录")}
                prefix={<FolderOpen size={16} aria-hidden="true" />}
                value={info.path || info.suggestedPath}
                readOnly
                autoComplete="off"
              />
              <Button icon={<Pencil size={14} />} disabled={state.loading} onClick={() => setEditing(true)}>
                {info.configured ? tr("修改路径") : tr("设置路径")}
              </Button>
            </Space.Compact>
          )}
        </PanelData>
      </section>
      {editing && info && (
        <RemoteDataDirModal
          mode={info.configured ? "change" : "setup"}
          connection={connection}
          info={info}
          onConfigured={(next) => {
            state.setData(next);
            setEditing(false);
          }}
          onCancel={() => setEditing(false)}
        />
      )}
    </>
  );
}
