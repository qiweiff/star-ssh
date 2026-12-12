import { useCallback, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { usePanelData } from "../hooks/usePanelData";
import { PanelData } from "./PanelData";
import { Button, Input, Progress, Space, Statistic, Table, Typography } from "antd";
import { Pencil, RefreshCw } from "lucide-react";
import type { ConnectionPayload, RemoteDataDirInfo, RemoteDiskInfo, RemoteSystemInfo } from "../types";
import { RemoteDataDirModal } from "./RemoteDataDirModal";

type SystemInfoPanelProps = {
  connection: ConnectionPayload;
};

function formatBytes(value?: number) {
  if (!value) {
    return "-";
  }

  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }

  return `${size.toFixed(size >= 10 || unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
}

function percent(used: number, total: number) {
  if (!total) {
    return 0;
  }
  return Math.round((used / total) * 100);
}

export function SystemInfoPanel({ connection }: SystemInfoPanelProps) {
  const [dataDirModalOpen, setDataDirModalOpen] = useState(false);
  const readSystemInfo = useCallback(async () => {
    const [systemInfo, dataDirInfo] = await Promise.all([
      invoke<RemoteSystemInfo>("get_star_ssh_system_info", { request: { connection } }),
      invoke<RemoteDataDirInfo>("get_remote_data_dir", { request: { connection } }),
    ]);
    return { systemInfo, dataDirInfo };
  }, [connection]);
  const state = usePanelData(connection, readSystemInfo);
  const { systemInfo = null, dataDirInfo } = state.data ?? {};

  const osName =
    systemInfo?.osRelease?.PRETTY_NAME ||
    systemInfo?.osRelease?.NAME ||
    `${systemInfo?.goos ?? "-"} ${systemInfo?.goarch ?? ""}`.trim();
  const memoryUsedKb =
    (systemInfo?.memoryTotalKb ?? 0) - (systemInfo?.memoryAvailableKb ?? systemInfo?.memoryFreeKb ?? 0);
  const memoryTotalBytes = (systemInfo?.memoryTotalKb ?? 0) * 1024;
  const memoryUsedBytes = memoryUsedKb * 1024;
  const rootDisk = systemInfo?.rootDisk;
  const storage = systemInfo?.storage ?? [];

  return (
    <section className="workspace-panel workspace-panel-framed system-panel">
      <div className="system-toolbar">
        <Typography.Text strong>系统</Typography.Text>
        <Button
          size="small"
          icon={<RefreshCw size={14} />}
          loading={state.loading}
          onClick={() => void state.refresh()}
        />
      </div>

      <PanelData state={state}>
        <div className="system-data-dir">
          <div className="system-data-dir-copy">
            <Typography.Text strong>远端数据目录</Typography.Text>
            <Typography.Text type="secondary">
              证书、网站、nginx 等持久化数据。修改空目录时会自动迁移。
            </Typography.Text>
          </div>
          <Space.Compact className="system-data-dir-input">
            <Input value={dataDirInfo?.path || dataDirInfo?.suggestedPath || ""} readOnly />
            <Button
              icon={<Pencil size={14} />}
              disabled={!dataDirInfo?.configured}
              onClick={() => setDataDirModalOpen(true)}
            >
              修改路径
            </Button>
          </Space.Compact>
        </div>
        {dataDirModalOpen && connection && dataDirInfo ? (
          <RemoteDataDirModal
            mode="change"
            connection={connection}
            info={dataDirInfo}
            onConfigured={(info) => {
              state.setData((data) => ({ ...data, dataDirInfo: info }));
              setDataDirModalOpen(false);
            }}
            onCancel={() => setDataDirModalOpen(false)}
          />
        ) : null}

        <div className="system-summary">
          <Statistic title="操作系统" value={osName || "-"} />
          <Statistic title="主机" value={systemInfo?.hostname || "-"} />
          <Statistic title="用户" value={systemInfo?.username || "-"} />
          <Statistic title="时间" value={formatRemoteTime(systemInfo)} />
          <Statistic title="时区" value={formatTimezone(systemInfo)} />
          <Statistic title="负载 1/5/15" value={formatLoad(systemInfo)} />
        </div>

        <div className="system-section">
          <Typography.Text strong>CPU / GPU</Typography.Text>
          <dl className="system-kv">
            <div>
              <dt>CPU</dt>
              <dd>{systemInfo?.cpu?.model || `${systemInfo?.cpuCount ?? "-"} 线程`}</dd>
            </div>
            <div>
              <dt>核心 / 线程</dt>
              <dd>
                {systemInfo?.cpu?.cores ?? "-"} / {systemInfo?.cpu?.threads ?? systemInfo?.cpuCount ?? "-"}
              </dd>
            </div>
            <div>
              <dt>GPU</dt>
              <dd>{systemInfo?.gpus?.map((gpu) => gpu.name).join("；") || "-"}</dd>
            </div>
          </dl>
        </div>

        <div className="system-section">
          <Typography.Text strong>内存 / 主盘</Typography.Text>
          <Space direction="vertical" className="system-meter-list">
            <Meter
              label="内存"
              used={memoryUsedBytes}
              total={memoryTotalBytes}
            />
            {rootDisk ? (
              <Meter label={`主盘 ${rootDisk.mountPoint}`} used={rootDisk.usedBytes} total={rootDisk.totalBytes} />
            ) : null}
          </Space>
        </div>

        <div className="system-section">
          <Typography.Text strong>存储</Typography.Text>
          <Table<RemoteDiskInfo>
            size="small"
            rowKey={(item) => `${item.device}-${item.mountPoint}`}
            pagination={false}
            dataSource={storage}
            columns={[
              { title: "挂载点", dataIndex: "mountPoint", ellipsis: true },
              { title: "文件系统", dataIndex: "fileSystem", width: 86 },
              { title: "容量", render: (_, item) => formatBytes(item.totalBytes), width: 84 },
              { title: "使用", render: (_, item) => `${percent(item.usedBytes, item.totalBytes)}%`, width: 70 },
            ]}
          />
        </div>
      </PanelData>
    </section>
  );
}

function formatLoad(systemInfo: RemoteSystemInfo | null) {
  const load = systemInfo?.load;
  if (!load) {
    return "-";
  }

  return `${load.oneMinute.toFixed(2)} / ${load.fiveMinutes.toFixed(2)} / ${load.fifteenMinutes.toFixed(2)}`;
}

function formatRemoteTime(systemInfo: RemoteSystemInfo | null) {
  const local = systemInfo?.time?.local;
  if (!local) {
    return "-";
  }

  return local.replace("T", " ").replace(/([+-]\d{2}:\d{2}|Z)$/, "");
}

function formatTimezone(systemInfo: RemoteSystemInfo | null) {
  const timeInfo = systemInfo?.time;
  if (!timeInfo) {
    return "-";
  }

  return `${timeInfo.timezone || "-"} ${formatUtcOffset(timeInfo.utcOffsetSeconds)}`;
}

function formatUtcOffset(offsetSeconds: number) {
  const sign = offsetSeconds >= 0 ? "+" : "-";
  const absolute = Math.abs(offsetSeconds);
  const hours = Math.floor(absolute / 3600);
  const minutes = Math.floor((absolute % 3600) / 60);
  return `UTC${sign}${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

function Meter({ label, used, total }: { label: string; used: number; total: number }) {
  return (
    <div className="system-meter">
      <div className="system-meter-label">
        <span>{label}</span>
        <span>
          {formatBytes(used)} / {formatBytes(total)}
        </span>
      </div>
      <Progress percent={percent(used, total)} size="small" />
    </div>
  );
}
