import { tr } from "../i18n";
import { useId, useState } from "react";
import { Button, Tooltip } from "antd";
import { ChevronRight, FolderCog, X } from "lucide-react";
import { RemotePathInput } from "../components/RemotePathInput";
import { useRemoteDataDirForm, type RemoteDataDirFormProps } from "../hooks/useRemoteDataDirForm";
import type { RemoteDataDirInfo } from "../types";

type DirectorySetup = RemoteDataDirFormProps & { serverName: string };

export function useRemoteDataDirPrompt(setup?: DirectorySetup) {
  // A fresh directory check belongs to a new SSH setup, even when the tab is reused.
  const [deferred, setDeferred] = useState<RemoteDataDirInfo>();
  const [editing, setEditing] = useState<RemoteDataDirInfo>();
  if (!setup) return {};

  const open = () => setEditing(setup.info);
  if (editing === setup.info) {
    return { banner: <RemoteDataDirForm {...setup} onCancel={() => setEditing(undefined)} /> };
  }
  if (deferred === setup.info) {
    return {
      action: (
        <Button type="link" size="small" icon={<FolderCog size={15} />} onClick={open}>
          {tr("设置数据目录")}
        </Button>
      ),
    };
  }
  return {
    banner: (
      <section className="workspace-directory" aria-label={tr("远端数据目录")}>
        <span className="workspace-directory-icon"><FolderCog size={21} aria-hidden="true" /></span>
        <div className="workspace-directory-copy" role="status">
          <strong>{tr("请设置远端数据目录")}</strong>
          <span>{tr("用于存放网站、证书和 Nginx 配置。暂不设置也能使用终端和文件管理。")}</span>
        </div>
        <div className="workspace-directory-actions">
          <Button type="text" onClick={() => setDeferred(setup.info)}>{tr("稍后")}</Button>
          <Button type="primary" onClick={open} icon={<ChevronRight size={15} />} iconPlacement="end">
            {tr("设置目录")}
          </Button>
        </div>
      </section>
    ),
  };
}

function RemoteDataDirForm(props: DirectorySetup & { onCancel: () => void }) {
  const inputId = useId();
  const { path, changePath, saving, saveError, submit } = useRemoteDataDirForm(props);
  return (
    <form className="workspace-directory" aria-label={tr("设置远端数据目录")} onSubmit={(event) => {
      event.preventDefault();
      void submit();
    }}>
      <span className="workspace-directory-icon"><FolderCog size={21} aria-hidden="true" /></span>
      <div className="workspace-directory-copy">
        <div className="workspace-directory-title">
          <label htmlFor={inputId}>{tr("设置远端数据目录")}</label>
          <Tooltip title={props.connection.host}>
            <span>{props.serverName}</span>
          </Tooltip>
        </div>
        <span className="workspace-directory-description">{tr("网站、证书和 Nginx 配置将保存在这台服务器上。")}</span>
      </div>
      <Tooltip title={tr("取消设置")}>
        <Button type="text" aria-label={tr("取消设置")} icon={<X size={16} />} disabled={saving} onClick={props.onCancel} />
      </Tooltip>
      <div className="workspace-directory-fields">
        <RemotePathInput id={inputId} connection={props.connection} mode="directory" singleLine
          value={path} disabled={saving} status={saveError ? "error" : undefined} onChange={changePath} />
        <div className="workspace-directory-actions">
          <Button disabled={saving} onClick={props.onCancel}>{tr("取消")}</Button>
          <Button type="primary" htmlType="submit" loading={saving}>{tr("使用此目录")}</Button>
        </div>
        {saveError ? <span role="alert">{saveError}</span> : (
          <Tooltip title={tr("目录指针保存在 {0}。含有其他文件的目录不能选用。", props.info.pointerPath)}>
            <span className="workspace-directory-hint">
              {tr("请选择空目录或已有的 StarSSH 数据目录。选择空目录时会自动迁移现有数据。")}
            </span>
          </Tooltip>
        )}
      </div>
    </form>
  );
}
