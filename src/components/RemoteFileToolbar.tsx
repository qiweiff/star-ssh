import { tr } from "../i18n";
import { Button, Input, Tooltip } from "antd";
import type { ReactNode } from "react";
import { ArrowLeft, ArrowRight, ArrowUp, RefreshCw, Upload } from "lucide-react";

type RemoteFileToolbarProps = {
  pathInput: string;
  onPathInputChange: (value: string) => void;
  onLoadPath: () => void;
  onLoadParent: () => void;
  onBack: () => void;
  onForward: () => void;
  canBack: boolean;
  canForward: boolean;
  refreshing?: boolean;
  onRefresh: () => void;
  onUpload: () => void;
  extraActions?: ReactNode;
};

export function RemoteFileToolbar({
  pathInput,
  onPathInputChange,
  onLoadPath,
  onLoadParent,
  onBack,
  onForward,
  canBack,
  canForward,
  refreshing,
  onRefresh,
  onUpload,
  extraActions,
}: RemoteFileToolbarProps) {
  return (
    <div className="file-toolbar">
      <div className="file-toolbar-navigation" role="group" aria-label={tr("目录导航")}>
        <Tooltip title={tr("后退")}>
          <Button
            aria-label={tr("后退")}
            size="small"
            disabled={!canBack}
            icon={<ArrowLeft size={15} />}
            onClick={onBack}
          />
        </Tooltip>
        <Tooltip title={tr("前进")}>
          <Button
            aria-label={tr("前进")}
            size="small"
            disabled={!canForward}
            icon={<ArrowRight size={15} />}
            onClick={onForward}
          />
        </Tooltip>
        <Tooltip title={tr("返回上一层")}>
          <Button
            aria-label={tr("返回上一层")}
            size="small"
            icon={<ArrowUp size={15} />}
            onClick={onLoadParent}
          />
        </Tooltip>
      </div>
      <Input
        className="file-path-input"
        aria-label={tr("远程目录路径")}
        value={pathInput}
        size="small"
        autoComplete="off"
        onChange={(event) => onPathInputChange(event.target.value)}
        onPressEnter={onLoadPath}
      />
      <div className="file-toolbar-actions" role="group" aria-label={tr("文件操作")}>
        <Tooltip title={tr("刷新")}>
          <Button aria-label={tr("刷新")} size="small" loading={refreshing} icon={<RefreshCw size={15} />} onClick={onRefresh} />
        </Tooltip>
        <Tooltip title={tr("上传文件")}>
          <Button aria-label={tr("上传文件")} size="small" icon={<Upload size={15} />} onClick={onUpload} />
        </Tooltip>
        {extraActions}
      </div>
    </div>
  );
}
