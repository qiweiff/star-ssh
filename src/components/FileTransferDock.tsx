import { localizeMessage, tr } from "../i18n";
import { LoadingIcon } from "./Loading";
import { TaskProgress } from "./TaskProgress";
import { Badge, Button, Tooltip, Typography } from "antd";
import {
  ArrowUpDown,
  ChevronDown,
  ChevronUp,
  Download,
  Eraser,
  Upload,
  X,
} from "lucide-react";
import type { FileTransferTask } from "../types";
import { formatRemoteFileSize } from "../utils/remoteFiles";
import { useScopedModal } from "../utils/tabScopedModal";
import { FileTypeIcon } from "./FileTypeIcon";

type FileTransferDockProps = {
  tasks: FileTransferTask[];
  open: boolean;
  collapsed: boolean;
  onOpen: () => void;
  onClose: () => void;
  onCollapsedChange: (collapsed: boolean) => void;
  onClearFinished: () => void;
  onRemoveTask: (id: string) => void;
  onCancelTask: (id: string) => void;
};

export function FileTransferDock({
  tasks,
  open,
  collapsed,
  onOpen,
  onClose,
  onCollapsedChange,
  onClearFinished,
  onRemoveTask,
  onCancelTask,
}: FileTransferDockProps) {
  const modal = useScopedModal();

  if (tasks.length === 0) {
    return null;
  }

  const runningCount = tasks.filter((task) => task.status === "running").length;
  const queuedCount = tasks.filter((task) => task.status === "queued").length;
  const activeCount = runningCount + queuedCount;
  const hasFinished = tasks.some(
    (task) => task.status !== "running" && task.status !== "queued",
  );

  if (!open) {
    return (
      <Tooltip title={tr("传输任务")}>
        <Badge count={activeCount} size="small" offset={[-4, 4]}>
          <Button
            className="file-transfer-dock-fab"
            type="primary"
            shape="circle"
            size="large"
            icon={activeCount > 0 ? <LoadingIcon size={18} /> : <ArrowUpDown size={18} />}
            aria-label={tr("传输任务")}
            onClick={onOpen}
          />
        </Badge>
      </Tooltip>
    );
  }

  return (
    <section className="file-transfer-dock" aria-label={tr("传输任务")}>
      <header className="file-transfer-dock-header">
        <ArrowUpDown size={15} className="file-transfer-dock-header-icon" />
        <Typography.Text strong className="file-transfer-dock-title">
          {tr("传输任务")}
        </Typography.Text>
        <Typography.Text type="secondary" className="file-transfer-dock-stats">
          {tr("{0} 个进行中 · {1} 个等待", runningCount, queuedCount)}
        </Typography.Text>
        <div className="file-transfer-dock-actions">
          <Tooltip title={tr("清理已结束")}>
            <Button
              type="text"
              size="small"
              icon={<Eraser size={14} />}
              aria-label={tr("清理已结束")}
              disabled={!hasFinished}
              onClick={onClearFinished}
            />
          </Tooltip>
          <Tooltip title={collapsed ? tr("展开") : tr("折叠")}>
            <Button
              type="text"
              size="small"
              icon={collapsed ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
              aria-label={collapsed ? tr("展开") : tr("折叠")}
              onClick={() => onCollapsedChange(!collapsed)}
            />
          </Tooltip>
          <Tooltip title={tr("关闭")}>
            <Button
              type="text"
              size="small"
              icon={<X size={15} />}
              aria-label={tr("关闭")}
              onClick={onClose}
            />
          </Tooltip>
        </div>
      </header>
      {collapsed ? null : (
        <div className="file-transfer-dock-list">
          {[...tasks].sort(compareTransferTasks).map((task) => (
            <TransferTaskRow
              key={task.id}
              task={task}
              onCancel={() => onCancelTask(task.id)}
              onRemove={() => onRemoveTask(task.id)}
              onShowError={() =>
                modal.error({
                  title: tr("传输失败详情"),
                  content: (
                    <Typography.Paragraph copyable>{task.error && localizeMessage(task.error)}</Typography.Paragraph>
                  ),
                  okText: tr("关闭"),
                })
              }
            />
          ))}
        </div>
      )}
    </section>
  );
}

function TransferTaskRow({
  task,
  onCancel,
  onRemove,
  onShowError,
}: {
  task: FileTransferTask;
  onCancel: () => void;
  onRemove: () => void;
  onShowError: () => void;
}) {
  const active = task.status === "running" || task.status === "queued";

  return (
    <div className="file-transfer-dock-item">
      <span className="file-transfer-dock-item-icon">
        <FileTypeIcon file={task} />
      </span>
      <div className="file-transfer-dock-item-main">
        <div className="file-transfer-dock-item-title">
          <Typography.Text ellipsis={{ tooltip: task.name }} className="file-transfer-dock-item-name">
            {task.name}
          </Typography.Text>
          <Tooltip title={task.direction === "upload" ? tr("上传") : tr("下载")}>
            {task.direction === "upload" ? (
              <Upload size={13} className="file-transfer-dock-direction" />
            ) : (
              <Download size={13} className="file-transfer-dock-direction" />
            )}
          </Tooltip>
        </div>
        <TransferTaskStatusLine task={task} onShowError={onShowError} />
      </div>
      <div className="file-transfer-dock-item-actions">
        {active ? (
          <Button type="link" size="small" danger onClick={onCancel}>
            {tr("取消")}
          </Button>
        ) : null}
        {!active && task.retry ? (
          <Button type="link" size="small" onClick={task.retry}>
            {tr("重试")}
          </Button>
        ) : null}
        {!active ? (
          <Button type="link" size="small" onClick={onRemove}>
            {tr("移除")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function TransferTaskStatusLine({
  task,
  onShowError,
}: {
  task: FileTransferTask;
  onShowError: () => void;
}) {
  if (task.status === "queued") {
    return <Typography.Text type="secondary">{tr("等待中")}</Typography.Text>;
  }

  if (task.status === "running") {
    const scanning = task.phase === "scanning";
    const measured = !scanning && task.totalBytes > 0;
    return <TaskProgress label={scanning ? tr("正在扫描目录") : task.direction === "upload" ? tr("正在上传") : tr("正在下载")}
      percent={measured ? Math.min(99, Math.floor(task.transferredBytes / task.totalBytes * 100)) : undefined}
      detail={measured && `${formatRemoteFileSize(task.transferredBytes)} / ${formatRemoteFileSize(task.totalBytes)}`} />;
  }

  if (task.status === "completed") {
    return (
      <Typography.Text className="file-transfer-dock-status-success">
        {task.direction === "upload" ? tr("已上传") : tr("已下载")}
        {task.totalBytes > 0 ? ` · ${formatRemoteFileSize(task.totalBytes)}` : ""}
      </Typography.Text>
    );
  }

  if (task.status === "failed") {
    return (
      <Typography.Text
        className="file-transfer-dock-status-error"
        ellipsis={{ tooltip: task.error && localizeMessage(task.error) }}
        onClick={task.error ? onShowError : undefined}
      >
        {task.error ? localizeMessage(task.error) : tr("传输失败")}
      </Typography.Text>
    );
  }

  return <Typography.Text type="secondary">{tr("已取消")}</Typography.Text>;
}

function compareTransferTasks(left: FileTransferTask, right: FileTransferTask) {
  const rank = (task: FileTransferTask) => {
    if (task.status === "running") {
      return 0;
    }
    if (task.status === "queued") {
      return 1;
    }
    return 2;
  };
  const order = rank(left) - rank(right);
  if (order !== 0) {
    return order;
  }
  return left.createdAt - right.createdAt;
}
