import { tr } from "../../i18n";
import { useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { usePanelData } from "../../hooks/usePanelData";
import { PanelData } from "../PanelData";
import { App as AntApp, Button, Descriptions, Typography } from "antd";
import { Copy, FolderOpen, FileText, TerminalSquare } from "lucide-react";
import type { ConnectionPayload, DockerContainerDetail } from "../../types";
import {
  buildDockerRunCommand,
  normalizeContainerDetail,
  shortId,
} from "./dockerShared";
import { copyTextToClipboard } from "../../utils/clipboard";
import { DockerPage, DockerToolbar } from "./dockerUi";

type DockerContainerDetailViewProps = {
  connection?: ConnectionPayload;
  name: string;
  onBack: () => void;
  onLogs: (name: string) => void;
  onExec: (name: string) => void;
  onOpenPath?: (path: string) => void;
};

export function DockerContainerDetailView({
  connection,
  name,
  onBack,
  onLogs,
  onExec,
  onOpenPath,
}: DockerContainerDetailViewProps) {
  const { message } = AntApp.useApp();
  const readDetail = useCallback(async () => {
    const detail = await invoke<DockerContainerDetail>("docker_container_inspect", { request: { connection, name } });
    return normalizeContainerDetail(detail);
  }, [connection, name]);
  const state = usePanelData(connection ? name : undefined, readDetail);
  const detail = state.data;

  async function copyRunCommand() {
    if (!detail) {
      return;
    }
    const command = buildDockerRunCommand(detail);
    try {
      await copyTextToClipboard(command);
      message.success(tr("已复制 docker run 命令"));
    } catch {
      message.error(tr("复制失败"));
    }
  }

  return (
    <DockerPage>
      <DockerToolbar
        title={name}
        subtitle={detail ? shortId(detail.id) : tr("容器详情")}
        onBack={onBack}
        extra={
          <>
            <Button size="small" icon={<FileText size={13} />} onClick={() => onLogs(name)}>
              {tr("日志")}
            </Button>
            <Button
              size="small"
              icon={<TerminalSquare size={13} />}
              disabled={detail?.state !== "running"}
              onClick={() => onExec(name)}
            >
              {tr("终端")}
            </Button>
            <Button size="small" icon={<Copy size={13} />} disabled={!detail} onClick={() => void copyRunCommand()}>
              {tr("复制 run")}
            </Button>
          </>
        }
      />
      <PanelData state={state} label={tr("正在读取容器详情")}>
        {detail && (
          <div className="docker-details">
            <Descriptions size="small" column={1}>
              <Descriptions.Item label={tr("镜像")}>{detail.image || "-"}</Descriptions.Item>
              <Descriptions.Item label={tr("状态")}>{detail.state}</Descriptions.Item>
              <Descriptions.Item label={tr("平台")}>{detail.platform || "-"}</Descriptions.Item>
              <Descriptions.Item label={tr("重启策略")}>{detail.restartPolicy || "no"}</Descriptions.Item>
              <Descriptions.Item label={tr("主机名")}>{detail.hostname || "-"}</Descriptions.Item>
              <Descriptions.Item label={tr("网络模式")}>{detail.networkMode || "-"}</Descriptions.Item>
              <Descriptions.Item label={tr("工作目录")}>{detail.workingDir || "-"}</Descriptions.Item>
              <Descriptions.Item label={tr("入口点")}>{detail.entrypoint?.join(" ") || "-"}</Descriptions.Item>
              <Descriptions.Item label={tr("命令")}>{detail.cmd?.join(" ") || "-"}</Descriptions.Item>
            </Descriptions>
            <DetailBlock title={tr("环境变量")} values={detail.env} />
            <DetailBlock
              title={tr("网络")}
              values={detail.networks.map((item) => `${item.name} ${item.ip || "-"} ${item.gateway || ""}`.trim())}
            />
            <div className="docker-detail-block">
              <Typography.Text strong>{tr("挂载")}</Typography.Text>
              {detail.mounts.length ? (
                <div className="docker-mount-list">
                  {detail.mounts.map((mount) => (
                    <div className="docker-mount-row" key={`${mount.source}:${mount.destination}`}>
                      <code>
                        {mount.source} → {mount.destination} ({mount.mode || mount.type})
                      </code>
                      {mount.source.startsWith("/") && onOpenPath ? (
                        <Button
                          size="small"
                          type="text"
                          icon={<FolderOpen size={13} />}
                          onClick={() => onOpenPath(mount.source)}
                        />
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : (
                <Typography.Text type="secondary">-</Typography.Text>
              )}
            </div>
            <DetailBlock
              title={tr("端口")}
              values={detail.ports.map((port) => (port.host ? `${port.container} -> ${port.host}` : port.container))}
            />
          </div>
        )}
      </PanelData>
    </DockerPage>
  );
}

function DetailBlock({ title, values }: { title: string; values: string[] }) {
  return (
    <div className="docker-detail-block">
      <Typography.Text strong>{title}</Typography.Text>
      <pre>{values.length ? values.join("\n") : "-"}</pre>
    </div>
  );
}
