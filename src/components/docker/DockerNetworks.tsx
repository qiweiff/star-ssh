import { tr } from "../../i18n";
import { useCallback, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { usePanelData } from "../../hooks/usePanelData";
import { PanelData } from "../PanelData";
import { App as AntApp, Button, Form, Input, Select, Space, Table, Typography } from "antd";
import { Plus, Trash2 } from "lucide-react";
import type { ColumnsType } from "antd/es/table";
import type {
  ConnectionPayload,
  DockerNetworkCreateRequest,
  DockerNetworkDetail,
  DockerNetworkInfo,
} from "../../types";
import { dockerReadOptions, formatDockerError, matchesKeyword } from "./dockerShared";
import { dockerLocateRowClass } from "./dockerLocate";
import {
  DockerEntityLink,
  DockerListControls,
  DockerPage,
  DockerToolbar,
  useDockerReturnHighlight,
} from "./dockerUi";
import type { DockerStatusFilter } from "./types";
import { useScopedModal } from "../../utils/tabScopedModal";

type DockerNetworksProps = {
  connection?: ConnectionPayload;
  listVisible: boolean;
  autoRefresh: boolean;
  refreshToken: number;
  view: "list" | "detail" | "create";
  name?: string;
  onAutoRefresh: (value: boolean) => void;
  onChanged: () => void;
  onOpenList: () => void;
  onOpenCreate: () => void;
  onOpenDetail: (name: string) => void;
};

export function DockerNetworks({
  connection,
  listVisible,
  autoRefresh,
  refreshToken,
  view,
  name,
  onAutoRefresh,
  onChanged,
  onOpenList,
  onOpenCreate,
  onOpenDetail,
}: DockerNetworksProps) {
  const { message } = AntApp.useApp();
  const modal = useScopedModal();
  const [keyword, setKeyword] = useState("");
  const [status] = useState<DockerStatusFilter>("all");
  const [containerName, setContainerName] = useState("");
  const [form] = Form.useForm<DockerNetworkCreateRequest>();

  const readList = useCallback(async () => {
    const items = await invoke<DockerNetworkInfo[]>("docker_network_list", { request: { connection } });
    return items ?? [];
  }, [connection]);
  const list = usePanelData(connection, readList, dockerReadOptions(refreshToken, autoRefresh && listVisible, view === "list"));
  const locate = useDockerReturnHighlight(listVisible && view === "list");

  function openDetail(networkName: string) {
    locate.markOpened(networkName);
    onOpenDetail(networkName);
  }

  const readDetail = useCallback(() =>
    invoke<DockerNetworkDetail>("docker_network_inspect", { request: { connection, name } }),
  [connection, name]);
  const details = usePanelData(view === "detail" ? name : undefined, readDetail, dockerReadOptions(refreshToken, autoRefresh));
  const detail = details.data;

  const visible = useMemo(
    () => (list.data ?? []).filter((item) => matchesKeyword([item.name, item.driver, item.scope, item.id], keyword)),
    [keyword, list.data],
  );

  function remove(item: DockerNetworkInfo) {
    if (!connection) {
      return;
    }
    modal.confirm({
      title: tr("删除网络 {0}？", item.name),
      okText: tr("删除"),
      okButtonProps: { danger: true },
      cancelText: tr("取消"),
      onOk: async () => {
        await invoke("docker_network_delete", { request: { connection, name: item.name } });
        message.success(tr("网络已删除"));
        onChanged();
      },
    });
  }

  async function createNetwork() {
    if (!connection) {
      return;
    }
    const values = await form.validateFields();
    try {
      await invoke("docker_network_create", {
        request: {
          connection,
          network: {
            name: values.name.trim(),
            driver: values.driver || "bridge",
            subnet: values.subnet?.trim() || undefined,
            gateway: values.gateway?.trim() || undefined,
          },
        },
      });
      message.success(tr("网络已创建"));
      onChanged();
      onOpenList();
    } catch (error) {
      message.error(formatDockerError(error));
    }
  }

  async function attach(action: "connect" | "disconnect") {
    if (!connection || !name || !containerName.trim()) {
      return;
    }
    try {
      await invoke(action === "connect" ? "docker_network_connect" : "docker_network_disconnect", {
        request: { connection, network: name, container: containerName.trim() },
      });
      message.success(action === "connect" ? tr("已连接容器") : tr("已断开容器"));
      setContainerName("");
      onChanged();
    } catch (error) {
      message.error(formatDockerError(error));
    }
  }

  if (view === "create") {
    return (
      <DockerPage>
        <DockerToolbar
          title={tr("创建网络")}
          onBack={onOpenList}
          extra={
            <Button type="primary" size="small" onClick={() => void createNetwork()}>
              {tr("创建")}
            </Button>
          }
        />
        <Form
          className="docker-create-form"
          form={form}
          layout="vertical"
          initialValues={{ driver: "bridge" }}
        >
          <Form.Item name="name" label={tr("名称")} rules={[{ required: true, message: tr("请输入名称") }]}>
            <Input placeholder="mynet" />
          </Form.Item>
          <Form.Item name="driver" label={tr("驱动")}>
            <Select
              options={[
                { label: "bridge", value: "bridge" },
                { label: "macvlan", value: "macvlan" },
                { label: "overlay", value: "overlay" },
              ]}
            />
          </Form.Item>
          <Form.Item name="subnet" label={tr("子网")}>
            <Input placeholder={tr("可选，例如 172.20.0.0/16")} />
          </Form.Item>
          <Form.Item name="gateway" label={tr("网关")}>
            <Input placeholder={tr("可选，例如 172.20.0.1")} />
          </Form.Item>
        </Form>
      </DockerPage>
    );
  }

  if (view === "detail" && name) {
    return (
      <DockerPage>
        <DockerToolbar title={name} subtitle={tr("网络详情")} onBack={onOpenList} />
        <PanelData state={details} label={tr("正在读取网络详情")}>
          {detail && (
            <div className="docker-details">
              <Typography.Paragraph>
                {tr("驱动")} {detail.driver || "-"} · {tr("范围")} {detail.scope || "-"}
                {detail.subnet ? ` · ${detail.subnet}` : ""}
                {detail.gateway ? ` · ${tr("网关")} ${detail.gateway}` : ""}
              </Typography.Paragraph>
              <Space.Compact className="docker-form-list">
                <Input
                  placeholder={tr("容器名")}
                  value={containerName}
                  onChange={(event) => setContainerName(event.target.value)}
                />
                <Button onClick={() => void attach("connect")}>{tr("连接")}</Button>
                <Button onClick={() => void attach("disconnect")}>{tr("断开")}</Button>
              </Space.Compact>
              <Table
                size="small"
                rowKey={(item) => item.name}
                pagination={false}
                dataSource={detail.containers ?? []}
                columns={[
                  { title: tr("容器"), dataIndex: "name" },
                  { title: "IP", dataIndex: "ipv4Address" },
                ]}
              />
            </div>
          )}
        </PanelData>
      </DockerPage>
    );
  }

  const columns: ColumnsType<DockerNetworkInfo> = [
    {
      title: tr("名称"),
      dataIndex: "name",
      ellipsis: true,
      render: (value: string) => (
        <DockerEntityLink onOpen={() => openDetail(value)}>{value}</DockerEntityLink>
      ),
    },
    { title: tr("驱动"), dataIndex: "driver", width: 90 },
    { title: tr("范围"), dataIndex: "scope", width: 90 },
    {
      title: "",
      width: 54,
      render: (_, item) => (
        <Button size="small" type="text" danger icon={<Trash2 size={13} />} onClick={() => remove(item)} />
      ),
    },
  ];

  return (
    <DockerPage>
      <DockerListControls
        keyword={keyword}
        status={status}
        autoRefresh={autoRefresh}
        loading={list.loading}
        onKeyword={setKeyword}
        onStatus={() => undefined}
        onRefresh={() => void list.refresh()}
        onAutoRefresh={onAutoRefresh}
        showStatus={false}
        extra={
          <Button size="small" icon={<Plus size={13} />} onClick={onOpenCreate}>
            {tr("创建")}
          </Button>
        }
      />
      <PanelData state={list} label={tr("正在读取网络列表")} skeletonColumns={columns} empty={visible.length ? undefined : keyword.trim() ? tr("没有匹配的网络") : tr("暂无网络")}>
        <div ref={locate.tableRef} className="docker-table-wrap">
          <Table<DockerNetworkInfo>
            className="docker-table"
            size="small"
            sticky
            rowKey={(item) => item.id || item.name}
            pagination={false}
            dataSource={visible}
            columns={columns}
            rowClassName={(item) => dockerLocateRowClass(item.name === locate.highlightKey)}
          />
        </div>
      </PanelData>
    </DockerPage>
  );
}
