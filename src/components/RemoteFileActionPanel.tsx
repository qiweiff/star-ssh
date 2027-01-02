import { tr } from "../i18n";
import { Button, Input, Space, Typography } from "antd";
import { createPortal } from "react-dom";
import type { RemoteFileActionType } from "../utils/remoteFileActions";
import type { RemoteFileNode } from "../utils/remoteFileTree";

export type FileActionType = RemoteFileActionType;

export type FileActionPanelState = {
  type: FileActionType;
  file: RemoteFileNode;
  x: number;
  y: number;
};

type RemoteFileActionPanelProps = {
  panel: FileActionPanelState;
  value: string;
  onValueChange: (value: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
};

const actionTitles: Record<FileActionType, string> = {
  get createFolder() { return tr("新建文件夹"); },
  get createFile() { return tr("新建文件"); },
  get rename() { return tr("重命名"); },
  get delete() { return tr("删除文件？"); },
};

const actionPlaceholders: Record<FileActionType, string> = {
  get createFolder() { return tr("文件夹名称"); },
  get createFile() { return tr("文件名称"); },
  get rename() { return tr("新名称"); },
  delete: "",
};

export function RemoteFileActionPanel({
  panel,
  value,
  onValueChange,
  onCancel,
  onSubmit,
}: RemoteFileActionPanelProps) {
  return createPortal(
    <div className="file-action-panel" style={{ left: panel.x, top: panel.y }}>
      <Typography.Text strong>{actionTitles[panel.type]}</Typography.Text>
      {panel.type === "delete" ? (
        <Typography.Text className="file-action-path" type="secondary">
          {panel.file.path}
        </Typography.Text>
      ) : (
        <Input
          autoFocus
          size="small"
          value={value}
          placeholder={actionPlaceholders[panel.type]}
          onChange={(event) => onValueChange(event.target.value)}
          onPressEnter={onSubmit}
        />
      )}
      <Space size={6}>
        <Button size="small" onClick={onCancel}>
          {tr("取消")}
        </Button>
        <Button size="small" type="primary" danger={panel.type === "delete"} onClick={onSubmit}>
          {panel.type === "delete" ? tr("删除") : tr("确定")}
        </Button>
      </Space>
    </div>,
    document.body,
  );
}
