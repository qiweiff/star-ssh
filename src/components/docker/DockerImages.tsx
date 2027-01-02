import { tr } from "../../i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { usePanelData } from "../../hooks/usePanelData";
import { ProgressTrack } from "../TaskProgress";
import { PanelData } from "../PanelData";
import { App as AntApp, Button, Input, Space, Table, Tag, Typography } from "antd";
import type { HookAPI } from "antd/es/modal/useModal";
import { Trash2 } from "lucide-react";
import type { ConnectionPayload, DockerImageInfo } from "../../types";
import { dockerReadOptions, filterImages, formatDockerError, isImageBusyError } from "./dockerShared";
import { DockerListControls, DockerPage, DockerToolbar } from "./dockerUi";
import type { DockerPullState, DockerStatusFilter } from "./types";
import { useScopedModal } from "../../utils/tabScopedModal";

type DockerImagesProps = {
  connection?: ConnectionPayload;
  autoRefresh: boolean;
  refreshToken: number;
  pullState: DockerPullState | null;
  onAutoRefresh: (value: boolean) => void;
  onChanged: () => void;
  onPullStart: (reference: string) => void;
  onPullStop: () => void;
  onPullClose: () => void;
};

export function DockerImages({
  connection,
  autoRefresh,
  refreshToken,
  pullState,
  onAutoRefresh,
  onChanged,
  onPullStart,
  onPullStop,
  onPullClose,
}: DockerImagesProps) {
  const { message } = AntApp.useApp();
  const modal = useScopedModal();
  const [acting, setActing] = useState(false);
  const [keyword, setKeyword] = useState("");
  const [status] = useState<DockerStatusFilter>("all");
  const pullViewRef = useRef<HTMLPreElement | null>(null);

  const readImages = useCallback(async () => {
    const images = await invoke<DockerImageInfo[]>("docker_image_list", { request: { connection } });
    return images ?? [];
  }, [connection]);
  const state = usePanelData(connection, readImages, dockerReadOptions(refreshToken, autoRefresh && !pullState));

  useEffect(() => {
    if (pullState?.status === "closed") {
      onChanged();
    }
  }, [onChanged, pullState?.status]);

  useEffect(() => {
    const element = pullViewRef.current;
    if (!element || !pullState?.output) {
      return;
    }
    element.scrollTop = element.scrollHeight;
  }, [pullState?.output]);

  const visible = useMemo(() => filterImages(state.data ?? [], keyword), [state.data, keyword]);

  async function promptPull() {
    const reference = await promptText(modal, tr("拉取镜像"), tr("镜像名称，例如 nginx:alpine"));
    if (reference) {
      onPullStart(reference);
    }
  }

  async function remove(image: DockerImageInfo) {
    if (!connection) {
      return;
    }
    const confirmed = await modal.confirm({
      title: tr("删除镜像 {0}？", image.repoTag || image.id),
      content: image.id,
      okText: tr("删除"),
      okButtonProps: { danger: true },
      cancelText: tr("取消"),
    });
    if (!confirmed) {
      return;
    }
    await deleteImage(image, false);
  }

  async function deleteImage(image: DockerImageInfo, force: boolean) {
    if (!connection) {
      return;
    }
    setActing(true);
    try {
      await invoke("docker_image_delete", {
        request: {
          connection,
          reference: image.repoTag || image.id,
          force,
        },
      });
      message.success(force ? tr("镜像已强制删除") : tr("镜像已删除"));
      onChanged();
    } catch (error) {
      const text = formatDockerError(error);
      if (!force && isImageBusyError(String(error))) {
        setActing(false);
        const confirmed = await modal.confirm({
          title: tr("镜像正在被占用"),
          content: tr("{0}\n\n是否强制删除？强制删除可能影响正在使用该镜像的容器。", text),
          okText: tr("强制删除"),
          okButtonProps: { danger: true },
          cancelText: tr("取消"),
        });
        if (confirmed) {
          await deleteImage(image, true);
        }
        return;
      }
      message.error(text);
    } finally {
      setActing(false);
    }
  }

  async function prune() {
    if (!connection) {
      return;
    }
    const confirmed = await modal.confirm({
      title: tr("清理 dangling 镜像？"),
      content: tr("将删除未被任何容器引用的悬空镜像，该操作不可恢复。"),
      okText: tr("清理"),
      okButtonProps: { danger: true },
      cancelText: tr("取消"),
    });
    if (!confirmed) {
      return;
    }
    setActing(true);
    try {
      await invoke("docker_image_prune", { request: { connection } });
      message.success(tr("已清理 dangling 镜像"));
      onChanged();
    } catch (error) {
      message.error(formatDockerError(error));
    } finally {
      setActing(false);
    }
  }

  if (pullState) {
    return (
      <DockerPage>
        <DockerToolbar
          title={tr("拉取镜像")}
          subtitle={pullState.reference}
          onBack={onPullClose}
          extra={
            pullState.status === "pulling" || pullState.status === "connecting" ? (
              <Button size="small" onClick={onPullStop}>
                {tr("停止")}
              </Button>
            ) : (
              <Button size="small" type="primary" onClick={onPullClose}>
                {tr("关闭")}
              </Button>
            )
          }
        />
        <div className="docker-pull-console">
          <Tag
            color={
              pullState.status === "error"
                ? "error"
                : pullState.status === "stopped"
                  ? "default"
                  : pullState.status === "closed"
                    ? "success"
                    : "processing"
            }
          >
            {pullState.status === "error"
              ? tr("拉取失败")
              : pullState.status === "stopped"
                ? tr("已停止")
                : pullState.status === "closed"
                  ? tr("拉取完成")
                  : tr("正在拉取")}
          </Tag>
          {(pullState.status === "connecting" || pullState.status === "pulling") &&
            <ProgressTrack label={tr("正在拉取镜像")} />}
          <pre ref={pullViewRef}>{pullState.output || (pullState.status === "connecting" ? tr("正在连接 Docker registry…") : "")}</pre>
        </div>
      </DockerPage>
    );
  }

  return (
    <DockerPage>
      <DockerListControls
        keyword={keyword}
        status={status}
        autoRefresh={autoRefresh}
        loading={state.loading || acting}
        onKeyword={setKeyword}
        onStatus={() => undefined}
        onRefresh={() => void state.refresh()}
        onAutoRefresh={onAutoRefresh}
        showStatus={false}
        extra={
          <>
            <Button size="small" onClick={() => void promptPull()}>
              {tr("拉取")}
            </Button>
            <Button size="small" onClick={() => void prune()}>
              {tr("清理 dangling")}
            </Button>
          </>
        }
      />
      <PanelData state={state} label={tr("正在读取镜像列表")} layout="table" empty={visible.length ? undefined : keyword.trim() ? tr("没有匹配的镜像") : tr("暂无镜像")}>
        <Table<DockerImageInfo>
          size="small"
          sticky
          rowKey={(image) => image.id + image.repoTag}
          pagination={{ pageSize: 12, size: "small" }}
          dataSource={visible}
          columns={[
            {
              title: tr("仓库:标签"),
              dataIndex: "repoTag",
              ellipsis: true,
              render: (value: string, image) => (
                <Space size={6}>
                  <Typography.Text ellipsis>{value}</Typography.Text>
                  {image.dangling ? <Tag color="warning">{tr("悬空镜像")}</Tag> : null}
                </Space>
              ),
            },
            { title: tr("大小"), dataIndex: "size", width: 86 },
            { title: tr("创建"), dataIndex: "created", width: 112, ellipsis: true },
            {
              title: "",
              width: 54,
              render: (_, image) => (
                <Button size="small" type="text" danger disabled={acting} icon={<Trash2 size={13} />} onClick={() => remove(image)} />
              ),
            },
          ]}
        />
      </PanelData>
    </DockerPage>
  );
}

function promptText(
  modal: Pick<HookAPI, "confirm">,
  title: string,
  placeholder: string,
) {
  let value = "";
  return new Promise<string | null>((resolve) => {
    const submit = () => resolve(value.trim());
    const instance = modal.confirm({
      className: "docker-prompt-modal",
      title,
      content: (
        <Input
          autoFocus
          placeholder={placeholder}
          onPressEnter={() => {
            submit();
            instance.destroy();
          }}
          onChange={(event) => {
            value = event.target.value;
          }}
        />
      ),
      okText: tr("确定"),
      cancelText: tr("取消"),
      width: 460,
      onOk: submit,
      onCancel: () => resolve(null),
    }) as { destroy: () => void };
  });
}
