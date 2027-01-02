import { tr } from "../../i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { usePanelData } from "../../hooks/usePanelData";
import { PanelData } from "../PanelData";
import { App as AntApp, Button, Form, Input, Table, Typography } from "antd";
import { FolderOpen, Plus, Trash2 } from "lucide-react";
import type { ColumnsType } from "antd/es/table";
import type { ConnectionPayload, DockerVolumeDetail, DockerVolumeInfo } from "../../types";
import { dockerReadOptions, formatDockerError, matchesKeyword } from "./dockerShared";
import { dockerLocatePageIndex, dockerLocateRowClass } from "./dockerLocate";
import {
  DockerEntityLink,
  DockerListControls,
  DockerPage,
  DockerToolbar,
  useDockerReturnHighlight,
} from "./dockerUi";
import type { DockerStatusFilter } from "./types";
import { useScopedModal } from "../../utils/tabScopedModal";

const VOLUME_PAGE_SIZE = 12;

type DockerVolumesProps = {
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
  onOpenPath?: (path: string) => void;
};

export function DockerVolumes({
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
  onOpenPath,
}: DockerVolumesProps) {
  const { message } = AntApp.useApp();
  const modal = useScopedModal();
  const [keyword, setKeyword] = useState("");
  const [status] = useState<DockerStatusFilter>("all");
  const [page, setPage] = useState(1);
  const [form] = Form.useForm<{ name: string; driver?: string }>();

  const readList = useCallback(async () => {
    const items = await invoke<DockerVolumeInfo[]>("docker_volume_list", { request: { connection } });
    return items ?? [];
  }, [connection]);
  const list = usePanelData(connection, readList, dockerReadOptions(refreshToken, autoRefresh && listVisible, view === "list"));
  const visibleRef = useRef<DockerVolumeInfo[]>([]);
  const locate = useDockerReturnHighlight(listVisible && view === "list", (key) => {
    const index = visibleRef.current.findIndex((item) => item.name === key);
    if (index >= 0) {
      setPage(dockerLocatePageIndex(index, VOLUME_PAGE_SIZE));
    }
  });

  function openDetail(volumeName: string) {
    locate.markOpened(volumeName);
    onOpenDetail(volumeName);
  }

  const readDetail = useCallback(() =>
    invoke<DockerVolumeDetail>("docker_volume_inspect", { request: { connection, name } }),
  [connection, name]);
  const details = usePanelData(view === "detail" ? name : undefined, readDetail, dockerReadOptions(refreshToken, autoRefresh));
  const detail = details.data;

  const visible = useMemo(
    () => (list.data ?? []).filter((item) => matchesKeyword([item.name, item.driver, item.mountpoint], keyword)),
    [keyword, list.data],
  );
  visibleRef.current = visible;

  useEffect(() => {
    setPage(1);
  }, [keyword]);

  function remove(item: DockerVolumeInfo) {
    if (!connection) {
      return;
    }
    modal.confirm({
      title: tr("删除卷 {0}？", item.name),
      okText: tr("删除"),
      okButtonProps: { danger: true },
      cancelText: tr("取消"),
      onOk: async () => {
        await invoke("docker_volume_delete", { request: { connection, name: item.name } });
        message.success(tr("卷已删除"));
        onChanged();
      },
    });
  }

  async function createVolume() {
    if (!connection) {
      return;
    }
    const values = await form.validateFields();
    try {
      await invoke("docker_volume_create", {
        request: {
          connection,
          name: values.name.trim(),
          driver: values.driver?.trim() || undefined,
        },
      });
      message.success(tr("卷已创建"));
      onChanged();
      onOpenList();
    } catch (error) {
      message.error(formatDockerError(error));
    }
  }

  if (view === "create") {
    return (
      <DockerPage>
        <DockerToolbar
          title={tr("创建卷")}
          onBack={onOpenList}
          extra={
            <Button type="primary" size="small" onClick={() => void createVolume()}>
              {tr("创建")}
            </Button>
          }
        />
        <Form className="docker-create-form" form={form} layout="vertical">
          <Form.Item name="name" label={tr("名称")} rules={[{ required: true, message: tr("请输入名称") }]}>
            <Input placeholder="data" />
          </Form.Item>
          <Form.Item name="driver" label={tr("驱动")}>
            <Input placeholder="local" />
          </Form.Item>
        </Form>
      </DockerPage>
    );
  }

  if (view === "detail" && name) {
    return (
      <DockerPage>
        <DockerToolbar
          title={name}
          subtitle={tr("卷详情")}
          onBack={onOpenList}
          extra={
            detail?.mountpoint && onOpenPath ? (
              <Button
                size="small"
                icon={<FolderOpen size={13} />}
                onClick={() => onOpenPath(detail.mountpoint)}
              >
                {tr("打开目录")}
              </Button>
            ) : null
          }
        />
        <PanelData state={details} label={tr("正在读取数据卷详情")}>
          {detail && (
            <div className="docker-details">
              <Typography.Paragraph>{tr("驱动")} {detail.driver || "-"}</Typography.Paragraph>
              <Typography.Paragraph>{tr("范围")} {detail.scope || "-"}</Typography.Paragraph>
              <Typography.Paragraph>{tr("创建")} {detail.createdAt || "-"}</Typography.Paragraph>
              <Typography.Paragraph>{tr("挂载点")} {detail.mountpoint || "-"}</Typography.Paragraph>
            </div>
          )}
        </PanelData>
      </DockerPage>
    );
  }

  const columns: ColumnsType<DockerVolumeInfo> = [
    {
      title: tr("名称"),
      dataIndex: "name",
      ellipsis: true,
      render: (value: string) => (
        <DockerEntityLink onOpen={() => openDetail(value)}>{value}</DockerEntityLink>
      ),
    },
    { title: tr("驱动"), dataIndex: "driver", width: 90 },
    {
      title: tr("挂载点"),
      dataIndex: "mountpoint",
      ellipsis: true,
      render: (value: string) => value || "-",
    },
    {
      title: "",
      width: 88,
      render: (_, item) => (
        <>
          {item.mountpoint && onOpenPath ? (
            <Button
              size="small"
              type="text"
              icon={<FolderOpen size={13} />}
              onClick={() => onOpenPath(item.mountpoint!)}
            />
          ) : null}
          <Button size="small" type="text" danger icon={<Trash2 size={13} />} onClick={() => remove(item)} />
        </>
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
      <PanelData state={list} label={tr("正在读取数据卷列表")} skeletonColumns={columns} empty={visible.length ? undefined : keyword.trim() ? tr("没有匹配的数据卷") : tr("暂无数据卷")}>
        <div ref={locate.tableRef} className="docker-table-wrap">
          <Table<DockerVolumeInfo>
            className="docker-table"
            size="small"
            sticky
            rowKey={(item) => item.name}
            pagination={{
              pageSize: VOLUME_PAGE_SIZE,
              size: "small",
              current: page,
              onChange: setPage,
            }}
            dataSource={visible}
            columns={columns}
            rowClassName={(item) => dockerLocateRowClass(item.name === locate.highlightKey)}
          />
        </div>
      </PanelData>
    </DockerPage>
  );
}
