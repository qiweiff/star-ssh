import { tr } from "../../i18n";
import { useCallback, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { usePanelData } from "../../hooks/usePanelData";
import { PanelData } from "../PanelData";
import { App as AntApp, Button, Dropdown, Form, Input, Space, Table, Tag, Tooltip, Typography } from "antd";
import { FileText, FolderOpen, Plus, TerminalSquare, Trash2 } from "lucide-react";
import type { ColumnsType } from "antd/es/table";
import type {
  ConnectionPayload,
  DockerComposeProject,
  DockerComposeService,
  RemoteFileEntry,
} from "../../types";
import { joinRemotePath } from "../../utils/remoteFiles";
import {
  composeDisplayStatus,
  composeFilePath,
  composeFolder,
  DEFAULT_COMPOSE_YAML,
  dockerReadOptions,
  filterComposeProjects,
  formatDockerError,
  normalizeComposeProject,
  normalizeComposeServices,
  serviceStatusColor,
  type DockerComposeProjectResponse,
  type DockerComposeServiceResponse,
} from "./dockerShared";
import { dockerLocateRowClass } from "./dockerLocate";
import {
  DockerEntityLink,
  DockerListControls,
  DockerPage,
  DockerPortList,
  DockerToolbar,
  useDockerReturnHighlight,
} from "./dockerUi";
import type { DockerStatusFilter } from "./types";
import { useScopedModal } from "../../utils/tabScopedModal";

type DockerComposeProps = {
  connection?: ConnectionPayload;
  listVisible: boolean;
  autoRefresh: boolean;
  refreshToken: number;
  view: "list" | "detail" | "create";
  project?: DockerComposeProject;
  onAutoRefresh: (value: boolean) => void;
  onChanged: () => void;
  onOpenList: () => void;
  onOpenCreate: () => void;
  onOpenDetail: (project: DockerComposeProject) => void;
  onLogs: (project: DockerComposeProject) => void;
  onOpenFolder: (path: string) => void;
  onOpenFile?: (file: RemoteFileEntry) => void;
  onExecContainer: (name: string) => void;
  onContainerLogs: (name: string) => void;
  onContainerDetail: (name: string) => void;
};

export function DockerCompose({
  connection,
  listVisible,
  autoRefresh,
  refreshToken,
  view,
  project,
  onAutoRefresh,
  onChanged,
  onOpenList,
  onOpenCreate,
  onOpenDetail,
  onLogs,
  onOpenFolder,
  onOpenFile,
  onExecContainer,
  onContainerLogs,
  onContainerDetail,
}: DockerComposeProps) {
  const { message } = AntApp.useApp();
  const modal = useScopedModal();
  const [keyword, setKeyword] = useState("");
  const [status, setStatus] = useState<DockerStatusFilter>("all");
  const [actionKey, setActionKey] = useState<string | null>(null);
  const [form] = Form.useForm<{ name: string; directory: string; filename: string; yaml: string }>();

  const readProjects = useCallback(async () => {
    const projects = await invoke<DockerComposeProjectResponse[] | null>("docker_compose_list", { request: { connection } });
    return (projects ?? []).map(normalizeComposeProject);
  }, [connection]);
  const list = usePanelData(connection, readProjects, dockerReadOptions(refreshToken, autoRefresh && listVisible, view === "list"));
  const listLocate = useDockerReturnHighlight(listVisible && view === "list");
  const serviceLocate = useDockerReturnHighlight(listVisible && view === "detail");

  function openDetail(item: DockerComposeProject) {
    listLocate.markOpened(item.name);
    onOpenDetail(item);
  }

  function openLogs(item: DockerComposeProject) {
    listLocate.markOpened(item.name);
    onLogs(item);
  }

  function openContainerDetail(name: string) {
    serviceLocate.markOpened(name);
    onContainerDetail(name);
  }

  function openContainerLogs(name: string) {
    serviceLocate.markOpened(name);
    onContainerLogs(name);
  }

  const readServices = useCallback(async () => {
    const services = await invoke<DockerComposeServiceResponse[] | null>("docker_compose_ps", {
      request: { connection, configFiles: project?.configFiles, project: project?.name },
    });
    return normalizeComposeServices(services);
  }, [connection, project]);
  const detail = usePanelData(view === "detail" ? project : undefined, readServices, dockerReadOptions(refreshToken, autoRefresh));
  const services = detail.data ?? [];

  const visible = useMemo(
    () => filterComposeProjects(list.data ?? [], keyword, status),
    [keyword, list.data, status],
  );

  async function control(target: DockerComposeProject, action: string, service?: string) {
    if (!connection) {
      return;
    }
    if (action === "down") {
      const confirmed = await modal.confirm({
        title: tr("停止并移除编排 {0}？", target.name),
        content: tr("将停止并移除该项目的容器，不会删除 compose 文件。"),
        okText: tr("停止并移除"),
        okButtonProps: { danger: true },
        cancelText: tr("取消"),
      });
      if (!confirmed) {
        return;
      }
    }
    const actionTarget = service ? `${target.name}/${service}` : target.name;
    setActionKey(`${actionTarget}:${action}`);
    try {
      await invoke("docker_compose_control", {
        request: { connection, configFiles: target.configFiles, action, project: target.name, service },
      });
      message.success(service ? tr("服务 {0} 操作已执行", service) : tr("Compose 操作已执行"));
      onChanged();
    } catch (error) {
      message.error(formatDockerError(error));
    } finally {
      setActionKey(null);
    }
  }

  async function createProject() {
    if (!connection) {
      return;
    }
    const values = await form.validateFields();
    const directory = values.directory.replace(/\/+$/, "");
    const filename = values.filename.trim() || "docker-compose.yml";
    const path = joinRemotePath(directory, filename);
    setActionKey("create");
    try {
      try {
        await invoke("file_create", {
          request: { connection, path: directory, isDirectory: true },
        });
      } catch {
        /* directory may already exist */
      }
      await invoke("file_write", {
        request: { connection, path, content: values.yaml },
      });
      await invoke("docker_compose_control", {
        request: { connection, configFiles: path, action: "up", project: values.name.trim() },
      });
      message.success(tr("编排已创建并启动"));
      onChanged();
      const created = {
        name: values.name.trim(),
        status: "running" as const,
        configFiles: path,
        services: [],
      };
      listLocate.markOpened(created.name);
      onOpenDetail(created);
    } catch (error) {
      message.error(formatDockerError(error));
    } finally {
      setActionKey(null);
    }
  }

  if (view === "create") {
    return (
      <DockerPage>
        <DockerToolbar
          title={tr("创建编排")}
          subtitle={tr("写入 compose 文件后执行 up -d")}
          onBack={onOpenList}
          extra={
            <Button type="primary" size="small" loading={actionKey === "create"} onClick={() => void createProject()}>
              {tr("创建并启动")}
            </Button>
          }
        />
        <Form
          className="docker-create-form"
          form={form}
          layout="vertical"
          initialValues={{
            filename: "docker-compose.yml",
            yaml: DEFAULT_COMPOSE_YAML,
          }}
        >
          <Form.Item name="name" label={tr("项目名称")} rules={[{ required: true, message: tr("请输入名称") }]}>
            <Input placeholder="myapp" />
          </Form.Item>
          <Form.Item name="directory" label={tr("远程目录")} rules={[{ required: true, message: tr("请输入目录") }]}>
            <Input placeholder="/opt/compose/myapp" />
          </Form.Item>
          <Form.Item name="filename" label={tr("文件名")}>
            <Input placeholder="docker-compose.yml" />
          </Form.Item>
          <Form.Item name="yaml" label={tr("Compose 内容")} rules={[{ required: true, message: tr("请输入 yaml") }]}>
            <Input.TextArea rows={16} />
          </Form.Item>
        </Form>
      </DockerPage>
    );
  }

  if (view === "detail" && project) {
    const folder = composeFolder(project);
    const file = composeFilePath(project);
    const columns: ColumnsType<DockerComposeService> = [
      {
        title: tr("服务"),
        dataIndex: "name",
        ellipsis: true,
        render: (value: string, service) =>
          service.container ? (
            <DockerEntityLink onOpen={() => openContainerDetail(service.container!)}>{value}</DockerEntityLink>
          ) : (
            value || "-"
          ),
      },
      { title: tr("容器"), dataIndex: "container", ellipsis: true, render: (value) => value || "-" },
      { title: tr("镜像"), dataIndex: "image", ellipsis: true },
      {
        title: tr("状态"),
        dataIndex: "status",
        width: 110,
        render: (value: string, service) => (
          <Dropdown
            trigger={["click"]}
            menu={{
              items: [
                { key: "up", label: tr("启动") },
                { key: "stop", label: tr("停止") },
                { key: "restart", label: tr("重启") },
                { key: "recreate", label: tr("重建") },
                { key: "kill", label: tr("强制停止"), danger: true },
                { key: "pause", label: tr("暂停") },
                { key: "unpause", label: tr("恢复运行") },
              ],
              onClick: ({ key }) => void control(project, String(key), service.name),
            }}
          >
            <Tag className="docker-status-tag" color={serviceStatusColor(value)}>
              {actionKey?.startsWith(`${project.name}/${service.name}:`) ? tr("执行中") : value || "-"}
            </Tag>
          </Dropdown>
        ),
      },
      {
        title: tr("端口"),
        dataIndex: "ports",
        width: "28%",
        render: (ports: string[]) => <DockerPortList ports={ports} />,
      },
      {
        title: "",
        width: 72,
        render: (_, service) => (
          <Space size={2}>
            <Tooltip title={tr("日志")}>
              <Button
                size="small"
                type="text"
                disabled={!service.container}
                icon={<FileText size={13} />}
                onClick={() => service.container && openContainerLogs(service.container)}
              />
            </Tooltip>
            <Tooltip title={tr("终端")}>
              <Button
                size="small"
                type="text"
                disabled={!service.container}
                icon={<TerminalSquare size={13} />}
                onClick={() => service.container && onExecContainer(service.container)}
              />
            </Tooltip>
          </Space>
        ),
      },
    ];
    return (
      <DockerPage>
        <DockerToolbar
          title={project.name}
          subtitle={project.configFiles}
          onBack={onOpenList}
          extra={
            <>
              <Button size="small" onClick={() => void control(project, "up")}>
                {tr("启动")}
              </Button>
              <Button size="small" onClick={() => void control(project, "restart")}>
                {tr("重启")}
              </Button>
              <Button size="small" onClick={() => void control(project, "recreate")}>
                {tr("重建")}
              </Button>
              <Button size="small" onClick={() => openLogs(project)}>
                {tr("日志")}
              </Button>
              <Button size="small" disabled={!folder} icon={<FolderOpen size={13} />} onClick={() => folder && onOpenFolder(folder)}>
                {tr("目录")}
              </Button>
              <Button
                size="small"
                disabled={!file || !onOpenFile}
                onClick={() =>
                  file &&
                  onOpenFile?.({
                    name: file.split("/").pop() || "docker-compose.yml",
                    path: file,
                    kind: "file",
                    size: 0,
                    permissions: "",
                  })
                }
              >
                {tr("编辑")}
              </Button>
              <Button size="small" danger onClick={() => void control(project, "down")}>
                {tr("停止并移除")}
              </Button>
            </>
          }
        />
        <PanelData state={detail} label={tr("正在读取服务列表")} skeletonColumns={columns} empty={services.length ? undefined : tr("暂无服务")}>
          <div ref={serviceLocate.tableRef} className="docker-table-wrap">
            <Table<DockerComposeService>
              size="small"
              rowKey={(service) => service.container || service.name}
              pagination={false}
              dataSource={services}
              columns={columns}
              rowClassName={(service) =>
                dockerLocateRowClass(
                  service.container === serviceLocate.highlightKey ||
                    service.name === serviceLocate.highlightKey,
                )
              }
            />
          </div>
        </PanelData>
      </DockerPage>
    );
  }

  const columns: ColumnsType<DockerComposeProject> = [
    {
      title: tr("项目"),
      dataIndex: "name",
      ellipsis: true,
      render: (value: string, item) => (
        <span className="docker-compose-project-cell">
          <DockerEntityLink onOpen={() => openDetail(item)}>{value}</DockerEntityLink>
          <Typography.Text type="secondary" ellipsis>
            {composeFolder(item) || item.configFiles || "-"}
          </Typography.Text>
        </span>
      ),
    },
    {
      title: tr("状态"),
      width: 108,
      render: (_, item) => {
        const display = composeDisplayStatus(item);
        return (
          <Dropdown
            trigger={["click"]}
            menu={{
              items: [
                { key: "up", label: tr("启动") },
                { key: "stop", label: tr("停止") },
                { key: "restart", label: tr("重启") },
                { key: "recreate", label: tr("重建") },
                { key: "kill", label: tr("强制停止"), danger: true },
                { key: "pause", label: tr("暂停") },
                { key: "unpause", label: tr("恢复运行") },
              ],
              onClick: ({ key }) => void control(item, String(key)),
            }}
          >
            <Tag className="docker-status-tag" color={display.color}>
              {actionKey?.startsWith(`${item.name}:`) ? tr("执行中") : display.label}
            </Tag>
          </Dropdown>
        );
      },
    },
    {
      title: tr("状态原文"),
      dataIndex: "rawStatus",
      ellipsis: true,
      render: (value: string, item) => value || item.status,
    },
    {
      title: "",
      width: 108,
      render: (_, item) => (
        <Space size={2}>
          <Tooltip title={tr("打开目录")}>
            <Button
              size="small"
              type="text"
              icon={<FolderOpen size={13} />}
              disabled={!composeFolder(item)}
              onClick={() => {
                const folder = composeFolder(item);
                if (folder) {
                  onOpenFolder(folder);
                }
              }}
            />
          </Tooltip>
          <Tooltip title={tr("日志")}>
            <Button size="small" type="text" icon={<FileText size={13} />} onClick={() => openLogs(item)} />
          </Tooltip>
          <Tooltip title={tr("停止并移除")}>
            <Button
              size="small"
              type="text"
              danger
              icon={<Trash2 size={13} />}
              loading={actionKey === `${item.name}:down`}
              onClick={() => void control(item, "down")}
            />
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
        loading={list.loading}
        onKeyword={setKeyword}
        onStatus={setStatus}
        onRefresh={() => void list.refresh()}
        onAutoRefresh={onAutoRefresh}
        extra={
          <Button size="small" icon={<Plus size={13} />} onClick={onOpenCreate}>
            {tr("创建")}
          </Button>
        }
      />
      <PanelData state={list} label={tr("正在读取编排列表")} skeletonColumns={columns} empty={visible.length ? undefined : keyword.trim() || status !== "all" ? tr("没有匹配的编排") : tr("暂无编排")}>
        <div ref={listLocate.tableRef} className="docker-table-wrap">
          <Table<DockerComposeProject>
            className="docker-compose-table"
            size="small"
            sticky
            rowKey={(item) => item.name}
            pagination={false}
            dataSource={visible}
            columns={columns}
            rowClassName={(item) => dockerLocateRowClass(item.name === listLocate.highlightKey)}
          />
        </div>
      </PanelData>
    </DockerPage>
  );
}
