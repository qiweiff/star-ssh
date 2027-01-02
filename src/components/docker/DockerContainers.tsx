import { tr } from "../../i18n";
import { useCallback, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { usePanelData } from "../../hooks/usePanelData";
import { PanelData } from "../PanelData";
import { App as AntApp, Button, Dropdown, Space, Table, Tag, Tooltip, Typography } from "antd";
import { FileText, Plus, TerminalSquare, Trash2 } from "lucide-react";
import type { ColumnsType } from "antd/es/table";
import type { ConnectionPayload, DockerContainerInfo } from "../../types";
import {
  containerDisplayStatus,
  dockerReadOptions,
  filterContainers,
  formatContainerIps,
  formatContainerNetworks,
  formatDockerError,
  formatPortItems,
  normalizeContainer,
} from "./dockerShared";
import { dockerLocateRowClass } from "./dockerLocate";
import {
  DockerEntityLink,
  DockerListControls,
  DockerPage,
  DockerPortList,
  StateDot,
  useDockerReturnHighlight,
} from "./dockerUi";
import type { DockerStatusFilter } from "./types";
import { useScopedModal } from "../../utils/tabScopedModal";

type DockerContainersProps = {
  connection?: ConnectionPayload;
  listVisible: boolean;
  autoRefresh: boolean;
  refreshToken: number;
  onAutoRefresh: (value: boolean) => void;
  onChanged: () => void;
  onCreate: () => void;
  onDetail: (name: string) => void;
  onLogs: (name: string) => void;
  onExec: (name: string) => void;
};

export function DockerContainers({
  connection,
  listVisible,
  autoRefresh,
  refreshToken,
  onAutoRefresh,
  onChanged,
  onCreate,
  onDetail,
  onLogs,
  onExec,
}: DockerContainersProps) {
  const { message } = AntApp.useApp();
  const modal = useScopedModal();
  const [keyword, setKeyword] = useState("");
  const [status, setStatus] = useState<DockerStatusFilter>("all");
  const [selected, setSelected] = useState<string[]>([]);
  const [actionKey, setActionKey] = useState<string | null>(null);

  const readContainers = useCallback(async (includeStats = false) => {
    const containers = await invoke<DockerContainerInfo[]>("docker_container_list", {
      request: { connection, includeStats },
    });
    return (containers ?? []).map(normalizeContainer);
  }, [connection]);
  const state = usePanelData(connection, readContainers, dockerReadOptions(refreshToken, autoRefresh && listVisible));
  const locate = useDockerReturnHighlight(listVisible);

  function openDetail(name: string) {
    locate.markOpened(name);
    onDetail(name);
  }

  function openLogs(name: string) {
    locate.markOpened(name);
    onLogs(name);
  }

  const visible = useMemo(
    () => filterContainers(state.data ?? [], keyword, status),
    [state.data, keyword, status],
  );

  async function control(name: string, action: string) {
    if (!connection) {
      return;
    }
    setActionKey(`${name}:${action}`);
    try {
      await invoke("docker_container_control", {
        request: { connection, name, action },
      });
      message.success(tr("操作已执行"));
      onChanged();
    } catch (error) {
      message.error(formatDockerError(error));
    } finally {
      setActionKey(null);
    }
  }

  function remove(container: DockerContainerInfo) {
    if (!connection) {
      return;
    }
    modal.confirm({
      title: tr("删除容器 {0}？", container.name),
      content: container.state === "running" ? tr("容器正在运行，将使用 --force 删除。") : container.image,
      okText: tr("删除"),
      okButtonProps: { danger: true },
      cancelText: tr("取消"),
      onOk: async () => {
        await invoke("docker_container_delete", {
          request: { connection, name: container.name, force: container.state === "running" },
        });
        message.success(tr("容器已删除"));
        onChanged();
      },
    });
  }

  async function batch(action: "start" | "stop" | "restart" | "delete") {
    if (!connection || selected.length === 0) {
      return;
    }
    if (action === "delete") {
      modal.confirm({
        title: tr("删除 {0} 个容器？", selected.length),
        okText: tr("删除"),
        okButtonProps: { danger: true },
        cancelText: tr("取消"),
        onOk: async () => {
          for (const name of selected) {
            const container = state.data?.find((item) => item.name === name);
            await invoke("docker_container_delete", {
              request: {
                connection,
                name,
                force: container?.state === "running",
              },
            });
          }
          setSelected([]);
          message.success(tr("批量删除完成"));
          onChanged();
        },
      });
      return;
    }
    for (const name of selected) {
      await invoke("docker_container_control", {
        request: { connection, name, action },
      });
    }
    setSelected([]);
    message.success(tr("批量操作完成"));
    onChanged();
  }

  const columns: ColumnsType<DockerContainerInfo> = [
    {
      title: tr("名称"),
      dataIndex: "name",
      ellipsis: true,
      render: (value: string, container) => (
        <DockerEntityLink leading={<StateDot state={container.state} />} onOpen={() => openDetail(container.name)}>
          {value}
        </DockerEntityLink>
      ),
    },
    { title: tr("镜像"), dataIndex: "image", ellipsis: true, width: 140 },
    {
      title: tr("状态"),
      width: 140,
      render: (_, container) => {
        const display = containerDisplayStatus(container);
        return (
          <Dropdown
            trigger={["click"]}
            menu={{
              items: [
                { key: "start", label: tr("启动") },
                { key: "stop", label: tr("停止") },
                { key: "restart", label: tr("重启") },
                { key: "kill", label: tr("强制停止"), danger: true },
                { key: "pause", label: tr("暂停") },
                { key: "unpause", label: tr("恢复运行") },
              ],
              onClick: ({ key }) => void control(container.name, String(key)),
            }}
          >
            <Tag className="docker-status-tag" color={display.color}>
              {actionKey?.startsWith(`${container.name}:`) ? tr("执行中") : display.label}
            </Tag>
          </Dropdown>
        );
      },
    },
    {
      title: tr("资源"),
      width: 110,
      render: (_, container) =>
        container.state === "running" && container.memUsage
          ? `${container.cpuPercent.toFixed(1)}% / ${container.memUsage || "-"}`
          : "-",
    },
    {
      title: tr("端口"),
      width: 190,
      render: (_, container) => <DockerPortList ports={formatPortItems(container.ports)} />,
    },
    {
      title: tr("网络"),
      ellipsis: true,
      width: 120,
      render: (_, container) => {
        const text = formatContainerIps(container.networks);
        const names = formatContainerNetworks(container.networks);
        return (
          <Tooltip title={names}>
            <Typography.Text ellipsis>{text === "-" ? names.split("\n")[0] || "-" : text}</Typography.Text>
          </Tooltip>
        );
      },
    },
    {
      title: "",
      width: 108,
      render: (_, container) => (
        <Space size={2}>
          <Tooltip title={tr("日志")}>
            <Button size="small" type="text" icon={<FileText size={13} />} onClick={() => openLogs(container.name)} />
          </Tooltip>
          <Tooltip title={tr("终端")}>
            <Button
              size="small"
              type="text"
              disabled={container.state !== "running"}
              icon={<TerminalSquare size={13} />}
              onClick={() => onExec(container.name)}
            />
          </Tooltip>
          <Tooltip title={tr("删除")}>
            <Button size="small" type="text" danger icon={<Trash2 size={13} />} onClick={() => remove(container)} />
          </Tooltip>
        </Space>
      ),
    },
  ];

  return (
    <DockerPage>
      <DockerListControls
        keyword={keyword}
        status={status}
        autoRefresh={autoRefresh}
        loading={state.loading}
        onKeyword={setKeyword}
        onStatus={setStatus}
        onRefresh={() => void state.refresh()}
        onAutoRefresh={onAutoRefresh}
        extra={
          <>
            <Button size="small" icon={<Plus size={13} />} onClick={onCreate}>
              {tr("创建")}
            </Button>
            <Tooltip title={tr("采集 CPU / 内存快照，可能需要更长时间")}>
              <Button size="small" onClick={() => void state.refresh(() => readContainers(true))}>
                {tr("资源")}
              </Button>
            </Tooltip>
            <Dropdown
              disabled={selected.length === 0}
              menu={{
                items: [
                  { key: "start", label: tr("启动") },
                  { key: "stop", label: tr("停止") },
                  { key: "restart", label: tr("重启") },
                  { key: "delete", label: tr("删除"), danger: true },
                ],
                onClick: ({ key }) => void batch(key as "start" | "stop" | "restart" | "delete"),
              }}
            >
              <Button size="small" disabled={selected.length === 0}>
                {tr("批量")}{selected.length ? ` (${selected.length})` : ""}
              </Button>
            </Dropdown>
          </>
        }
      />
      <PanelData state={state} label={tr("正在读取容器列表")} skeletonColumns={columns} empty={visible.length ? undefined : keyword.trim() || status !== "all" ? tr("没有匹配的容器") : tr("暂无容器")}>
        <div ref={locate.tableRef} className="docker-table-wrap">
          <Table<DockerContainerInfo>
            className="docker-table"
            size="small"
            sticky
            scroll={{ x: 986 }}
            rowKey={(container) => container.id || container.name}
            pagination={false}
            dataSource={visible}
            columns={columns}
            rowClassName={(container) => dockerLocateRowClass(container.name === locate.highlightKey)}
            rowSelection={{
              selectedRowKeys: selected,
              onChange: (keys) => setSelected(keys.map(String)),
            }}
          />
        </div>
      </PanelData>
    </DockerPage>
  );
}
