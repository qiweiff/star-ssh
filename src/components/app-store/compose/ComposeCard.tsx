import { mark, localizeMessage, tr } from "../../../i18n";
import { SkeletonBar } from "../../Loading";
import { useCallback, useLayoutEffect, useState } from "react";
import { WorkspaceActivity } from "../../../utils/workspaceActivity";
import { Alert, App, Button, Space, Tag, Tooltip, Typography } from "antd";
import { ArrowUpRight, Download, HardDrive } from "lucide-react";
import { connectionTarget } from "../../../utils/terminalSessions";
import { appErrorMessage } from "../../../utils/errors";
import { usePanelData } from "../../../hooks/usePanelData";
import { InstallProgress, useAppInstaller } from "../../InstallProgress";
import type { CardProps } from "../AppStorePanel";
import { cardBadge } from "../catalogFilters";
import { InstallDialog } from "../InstallDialog";
import { composeAction, composeCard, composeUpgrade, composeVersion, retainedVolume, type ComposeProgress } from "./model";
import { bindingFromDraft, draftBinding } from "./binding";
import { BindingFields } from "./BindingFields";
import { ComposeManager } from "./ComposeManager";
import { VolumeRemoval } from "./VolumeRemoval";
import { storeIcon } from "../registry";
import styles from "../AppStorePanel.module.css";
import css from "./Compose.module.css";

export function ComposeCard(props: CardProps) {
  const { app, connection, revision, refreshKey, preview, installing, setInstalling, report, managing, manage, meta, hidden, openWorkspace } = props;
  const id = app.id;
  const spec = app.compose!;
  const Icon = storeIcon(app);
  const target = connection && connectionTarget(connection);
  const { message } = App.useApp();
  const installer = useAppInstaller();
  const [draft, setDraft] = useState(() => draftBinding(spec.port));
  const [dialog, setDialog] = useState<number>();
  const [issue, setIssue] = useState("");
  const read = useCallback(() => composeAction(connection!, id, revision, { type: "status" }), [connection, id, revision]);
  const { data, loading, refresh, error } = usePanelData(target, read,
    { refreshKey: `${refreshKey}:${revision}`, auto: !preview || managing !== id,
      pollMs: !preview && managing === id && !installing ? 30000 : undefined });
  const installed = !!data?.installed;
  const card = data && composeCard(data);
  const upgrade = !error ? composeUpgrade(data, spec.tag, revision) : undefined;
  const retained = data && retainedVolume(data);
  const missing = data?.state === "volumeMissing";
  const { label, color } = cardBadge({
    busyLabel: installer.busy ? mark("安装中") : undefined, error, label: card?.label,
    color: missing || data?.state === "pending" ? "warning" : data?.state === "healthy" ? "success" : data?.state === "unhealthy" ? "error" : "default",
  });
  const manageable = installed && !error && !data?.blocked && !missing && card?.need === "ready";
  useLayoutEffect(() => report(id, { installed, label, manageable, loading, failed: !!error }), [report, id, installed, label, manageable, loading, error]);
  const binding = bindingFromDraft(draft);
  const locked = !connection || !data || !!installing || loading || !!error || !!data?.blocked;
  const ready = !locked && card?.need === "ready" && !!binding && dialog === revision && !installed && !missing;
  const version = composeVersion(data, spec.tag);

  async function removeVolume(confirm: string) {
    if (locked || !connection || !retained || confirm !== retained.volume) return;
    setInstalling(id);
    setIssue("");
    try {
      await composeAction(connection, id, revision, { type: retained.type, instance: retained.instance, confirm });
      message.success(missing ? tr("已清理 {0} 的保留记录", app.name) : tr("已删除数据卷 {0}", retained.volume));
    } catch (e) {
      setIssue(appErrorMessage(e));
    } finally {
      await refresh();
      setInstalling(undefined);
    }
  }

  async function install() {
    if (!ready || !connection || !binding) return;
    setInstalling(id);
    setIssue("");
    try {
      await installer.run<unknown, ComposeProgress>(
        progress => composeAction(connection, id, revision, { type: "install", binding }, progress),
        event => ({ stage: "custom", ...event }), refresh, { stage: "checking" });
      setDialog(undefined);
      message.success(tr("{0} 已安装，健康检查通过", app.name));
    } catch (e) {
      setIssue(appErrorMessage(e));
    } finally {
      setInstalling(undefined);
    }
  }

  if (managing === id && connection) {
    return <WorkspaceActivity active={!preview}>
      <ComposeManager key={data?.instance || target} {...props} connection={connection} status={data} loading={loading} error={error} refresh={refresh} />
    </WorkspaceActivity>;
  }
  return <article className={styles.item} aria-busy={loading} hidden={!!managing || hidden}>
    <div className={styles.line}>
      <div className={styles.icon}><Icon size={24} /></div>
      <div>
        <Space size={6} wrap>
          <Typography.Text strong>{app.name}</Typography.Text>
          {upgrade && !upgrade.recovery && <Tooltip title={tr("可更新至 {0}", upgrade.to)}><Tag color="processing">{tr("可更新")}</Tag></Tooltip>}
        </Space>
        <div className={styles.meta}>{meta}</div>
      </div>
      <div className={styles.status}>
        {label && <Tag color={color}>{localizeMessage(label)}</Tag>}
      </div>
    </div>
    <div className={styles.description}>{localizeMessage(app.description)}</div>
    {(error || data?.blocked) && <Alert type="warning" showIcon title={error || data?.blocked} />}
    {issue && !dialog && <Alert type="error" showIcon title={issue} closable onClose={() => setIssue("")} />}
    <div className={styles.foot}>
      {installer.progress ? <>
        <div className={styles.workspaceProgress}><InstallProgress step={installer.progress} /></div>
        <Button size="small" onClick={() => setDialog(revision)}>{tr("查看进度")}</Button>
      </> : loading && !data ? <><Typography.Text type="secondary">{version}</Typography.Text><SkeletonBar width={78} height={30} /></> : <>
        <Typography.Text type="secondary">{version}</Typography.Text>
        <Space wrap>
          {retained && target && <VolumeRemoval
            key={JSON.stringify([target, revision, retained.instance, retained.volume, retained.type])}
            server={target} app={app} volume={retained.volume}
            disabled={locked || !!dialog} recordOnly={missing} remove={removeVolume} />}
          {!missing && <Button disabled={locked} type={installed ? "default" : "primary"}
            icon={installed || (card && card.need !== "ready") ? <ArrowUpRight size={15} /> : <Download size={15} />}
            onClick={() => {
              if (card?.need !== "ready") return openWorkspace("docker", true);
              if (installed) return manage(id);
              setDraft(draftBinding(spec.port, data?.binding));
              setIssue("");
              setDialog(revision);
            }}>{card?.button || tr("安装")}</Button>}
        </Space>
      </>}
    </div>
    <InstallDialog installer={installer} open={dialog !== undefined} title={tr("安装 {0}", app.name)} width={608}
      onCancel={() => setDialog(undefined)} onMinimize={() => setDialog(undefined)}
      onOk={() => void install()} okButtonProps={{ disabled: !ready }} okText={tr("安装并启动")} cancelText={tr("取消")}>
      <div className={styles.dialog}>
        <div className={css.recipe}>
          <Space><Icon size={16} /><Typography.Text strong>{spec.image}:{version}</Typography.Text></Space>
          <Typography.Text type="secondary">{data?.retained
            ? spec.database ? tr("使用原镜像版本、密码和数据卷。定时备份需重新启用。")
              : tr("使用原镜像版本和数据卷。重新安装后，可在管理页检查更新。")
            : tr("镜像由目标服务器拉取，按已验签目录中的摘要校验。")}</Typography.Text>
          {spec.database && !data?.retained && <Typography.Text type="secondary">
            {tr("首次安装会生成随机密码，已有配置和密码将沿用。安装后可在「概览与连接」复制连接信息。")}
          </Typography.Text>}
        </div>
        <BindingFields id={id} port={spec.port} database={!!spec.database} value={draft} onChange={setDraft} disabled={installer.busy} />
        <div className={css.recipe}>
          <Space><HardDrive size={16} /><Typography.Text strong>{data?.retained ? tr("复用保留的数据卷") : tr("独立数据卷")}</Typography.Text></Space>
          <Typography.Text type="secondary">starssh-{id}_data → {spec.dataPath}</Typography.Text>
          <Typography.Text type="secondary">{tr("随 Docker 启动，手动停止后保持停止。卸载保留数据卷。")}</Typography.Text>
        </div>
        {dialog !== revision && <Alert type="warning" title={tr("应用目录已更新，请重新打开安装窗口。")} />}
        {(issue || error) && <Alert type="error" showIcon title={issue || error} />}
      </div>
    </InstallDialog>
  </article>;
}
