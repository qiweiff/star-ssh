import { tr } from "../../i18n";
import { App as AntApp, Button, Table } from "antd";
import { invoke } from "@tauri-apps/api/core";
import { useCallback, useState, type ReactNode } from "react";
import type { DockerEngine } from "./engine";
import type {
  ConnectionPayload,
  DockerDashboard,
  DockerSystemDf,
} from "../../types";
import { formatDockerError } from "./dockerShared";
import { DockerPage, DockerToolbar } from "./dockerUi";
import { requestDockerStorage } from "./dockerStorage";
import { usePanelData } from "../../hooks/usePanelData";
import { PanelData } from "../PanelData";
import { useScopedModal } from "../../utils/tabScopedModal";

type DockerOverviewProps = {
  connection: ConnectionPayload;
  dashboard: DockerDashboard | null;
  engine: DockerEngine;
  composeNotice?: ReactNode;
  onRefresh: () => void;
  loading: boolean;
};

const PRUNE_KINDS = [
  { kind: "container", get label() { return tr("清理停止的容器"); } },
  { kind: "image", get label() { return tr("清理 dangling 镜像"); } },
  { kind: "volume", get label() { return tr("清理未使用的卷"); } },
  { kind: "network", get label() { return tr("清理未使用的网络"); } },
  { kind: "system", get label() { return tr("系统清理"); } },
] as const;

export function DockerOverview({
  connection,
  dashboard,
  engine,
  composeNotice,
  onRefresh,
  loading,
}: DockerOverviewProps) {
  const { message } = AntApp.useApp();
  const modal = useScopedModal();
  const [pruning, setPruning] = useState<string | null>(null);
  const readStorage = useCallback(() => requestDockerStorage(connection), [connection]);
  const storage = usePanelData(dashboard ? connection : undefined, readStorage);

  function refreshOverview() {
    onRefresh();
    void storage.refresh();
  }

  const cards = [
    {
      label: tr("容器"),
      value: dashboard
        ? `${dashboard.containerRunning}/${dashboard.containerTotal}`
        : "-",
    },
    { label: tr("镜像"), value: dashboard ? String(dashboard.imageCount) : "-" },
    { label: tr("编排"), value: dashboard ? String(dashboard.composeCount) : "-" },
    { label: tr("网络"), value: dashboard ? String(dashboard.networkCount) : "-" },
    { label: tr("卷"), value: dashboard ? String(dashboard.volumeCount) : "-" },
  ];

  function prune(kind: (typeof PRUNE_KINDS)[number]["kind"], label: string) {
    modal.confirm({
      title: tr("{0}？", label),
      content:
        kind === "system"
          ? tr("将清理停止的容器、dangling 镜像、未使用网络和构建缓存。")
          : tr("该操作不可恢复。"),
      okText: tr("清理"),
      okButtonProps: { danger: true },
      cancelText: tr("取消"),
      onOk: async () => {
        setPruning(kind);
        try {
          await invoke("docker_prune", { request: { connection, kind } });
          message.success(tr("清理完成"));
          refreshOverview();
        } catch (error) {
          message.error(formatDockerError(error));
        } finally {
          setPruning(null);
        }
      },
    });
  }

  return (
    <DockerPage>
      <DockerToolbar
        title={tr("概览")}
        subtitle={`Docker Engine ${engine.version}${engine.compose ? " · Compose " + engine.compose : ""}`}
        extra={
          <Button size="small" loading={loading} onClick={refreshOverview}>
            {tr("刷新")}
          </Button>
        }
      />
      {composeNotice}
      <div className="docker-overview">
        {cards.map((item) => (
          <div className="docker-overview-item" key={item.label}>
            <span>{item.label}</span>
            <strong>{item.value}</strong>
          </div>
        ))}
      </div>
      <div className="docker-section">
        <DockerToolbar
          title={tr("磁盘占用")}
          extra={
            <Button size="small" loading={storage.loading} onClick={() => void storage.refresh()}>
              {tr("刷新磁盘统计")}
            </Button>
          }
        />
        <PanelData state={storage} label={tr("正在读取磁盘用量")} layout="table">
          <DockerStorageTable data={storage.data} />
        </PanelData>
      </div>
      <div className="docker-prune-actions">
        {PRUNE_KINDS.map((item) => (
          <Button
            key={item.kind}
            size="small"
            danger={item.kind === "system"}
            loading={pruning === item.kind}
            onClick={() => prune(item.kind, item.label)}
          >
            {item.label}
          </Button>
        ))}
      </div>
    </DockerPage>
  );
}

function DockerStorageTable({ data }: { data?: DockerSystemDf }) {
  const rows = [
    { key: "images", type: tr("镜像"), ...data?.images },
    { key: "containers", type: tr("容器"), ...data?.containers },
    { key: "volumes", type: tr("卷"), ...data?.volumes },
  ];
  return (
    <Table
      size="small"
      rowKey="key"
      pagination={false}
      dataSource={rows}
      columns={[
        { title: tr("类型"), dataIndex: "type" },
        {
          title: tr("总数"),
          dataIndex: "total",
          width: 80,
          render: (value) => value ?? "-",
        },
        {
          title: tr("活跃"),
          dataIndex: "active",
          width: 80,
          render: (value) => value ?? "-",
        },
        {
          title: tr("大小"),
          dataIndex: "size",
          width: 110,
          render: (value) => value || "-",
        },
        {
          title: tr("可回收"),
          dataIndex: "reclaimable",
          render: (value) => value || "-",
        },
      ]}
    />
  );
}
