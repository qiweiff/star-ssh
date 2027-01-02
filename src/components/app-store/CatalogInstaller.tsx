import { localizeMessage, tr } from "../../i18n";
import { useRef, useState } from "react";
import { Alert, App, Button, Descriptions, Select, Space, Typography } from "antd";
import { ArrowUpRight, Download } from "lucide-react";
import type { ConnectionPayload } from "../../types";
import { appErrorMessage } from "../../utils/errors";
import { useStoreIssue } from "./useStoreIssue";
import { InstallProgress, useAppInstaller } from "../InstallProgress";
import { InstallDialog } from "./InstallDialog";
import { newerVersion, requiresStop, type CatalogAppId, type NativeStatus, type StoreApp } from "./store";
import styles from "./AppStorePanel.module.css";

export type InstallDetails = {
  source: string;
  service: string;
  notice: string;
  success?: string;
};

type Props = {
  app: StoreApp & { id: CatalogAppId };
  revision: number;
  connection: ConnectionPayload;
  status: NativeStatus;
  details: InstallDetails;
  locked: boolean;
  refresh: () => Promise<void>;
  onInstalling: (busy: boolean) => void;
  onManage?: () => void;
};

export function CatalogInstaller({ app, revision, connection, status, details, locked, refresh, onInstalling, onManage }: Props) {
  const { message } = App.useApp();
  const installer = useAppInstaller();
  const [open, setOpen] = useState(false);
  const [error, setError] = useStoreIssue();
  const [selection, setSelection] = useState({ version: "", revision: 0 });
  const collapsed = useRef(false);
  const { version, state } = status;
  const { releases, name } = app;
  const latest = releases[0]?.version;
  const upgrade = !!latest && newerVersion(latest, version);
  const disabled = locked || installer.busy || state === "starting" || state === "stopping" || !latest;
  const canConfirm = !disabled && !(requiresStop(app.id) && state === "running")
    && selection.revision === revision && selection.version !== version;

  function chooseVersion() {
    collapsed.current = false;
    setError();
    setSelection({ version: latest, revision });
    setOpen(true);
  }

  async function install() {
    if (!canConfirm) return;
    setError();
    onInstalling(true);
    try {
      await installer.install(connection, {
        app: "catalog", id: app.id, arch: status.arch, expected: `${version}@${state}`, ...selection,
      }, refresh);
      setOpen(false);
      message.success(details.success ?? (version ? tr("{0} 版本已更新", name) : tr("{0} 安装成功", name)));
    } catch (reason) {
      setError(reason);
      if (collapsed.current) message.error(appErrorMessage(reason));
    } finally {
      onInstalling(false);
    }
  }

  const failure = error && <Alert showIcon type="error" title={error} closable onClose={() => setError()} />;
  if (status.blocked) return <><Alert type="warning" title={localizeMessage(status.blocked)} showIcon />{failure}</>;
  return (
    <>
      <div className={styles.foot}>
        {installer.progress ? <InstallProgress step={installer.progress} version={selection.version} /> : <>
          <Space wrap>
            <Typography.Text type="secondary">{version ? `v${version}` : tr("推荐 v{0}", latest)}</Typography.Text>
            {upgrade && <Typography.Text type="success">{tr("可更新至 v{0}", latest)}</Typography.Text>}
          </Space>
          <Space wrap>
            <Button type={!version || upgrade ? "primary" : "text"} disabled={disabled} onClick={chooseVersion}
              icon={<Download size={15} />}>{!version ? tr("安装") : upgrade ? tr("更新") : tr("切换版本")}</Button>
            {version && onManage && <Button icon={<ArrowUpRight size={15} />} disabled={disabled} onClick={onManage}>{tr("管理")}</Button>}
          </Space>
        </>}
      </div>
      {!open && failure}
      <InstallDialog open={open} installer={installer} version={selection.version}
        title={version ? tr("切换 {0} 版本", name) : tr("安装 {0}", name)}
        onCancel={() => { setOpen(false); setError(); }}
        onMinimize={() => { collapsed.current = true; setOpen(false); }}
        okText={version ? tr("确认切换") : tr("确认安装")} cancelText={tr("取消")}
        okButtonProps={{ disabled: !canConfirm }} onOk={() => void install()}>
        <div className={styles.dialog}>
          <Descriptions column={1} size="small" items={[
            { key: "host", label: tr("服务器"), children: `${connection.host} · Linux ${status.arch}` },
            { key: "source", label: tr("来源"), children: details.source },
            { key: "version", label: tr("选择版本"), children: <Select aria-label={tr("{0} 版本", app.name)} value={selection.version}
              disabled={disabled} onChange={next => setSelection({ version: next, revision })}
              options={releases.map(item => ({ value: item.version, label: `v${item.version}${version === item.version ? " " + tr("（当前）") : ""}` }))} /> },
            { key: "dir", label: tr("安装目录"), children: status.dir },
            { key: "service", label: tr("系统服务"), children: details.service },
          ]} />
          <Alert showIcon type={state === "running" ? "warning" : "info"} title={details.notice} />
          {selection.revision !== revision && <Alert showIcon type="warning" title={tr("应用目录已更新，请重新选择版本。")} />}
          {error && <Alert showIcon type="error" title={error} />}
        </div>
      </InstallDialog>
    </>
  );
}
