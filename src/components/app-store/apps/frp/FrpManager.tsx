import { tr } from "../../../../i18n";
import { PanelLoading } from "../../../Loading";
import { useEffect, useMemo, useState } from "react";
import { Alert, Button, Dropdown, Space, Tabs, Tooltip, Typography } from "antd";
import { ArrowLeft, Ellipsis, FileCode2, List, Monitor, RefreshCw, Server, Trash2 } from "lucide-react";
import { useAppManager, type AppManagerProps } from "../../useAppManager";
import { useStoreMenuGuard } from "../../storeMenu";
import { ServiceControls, ServiceLogs } from "../../ServiceControls";
import { serviceLabel } from "../../store";
import { useWorkspaceActive } from "../../../../utils/workspaceActivity";
import { ScopedModal } from "../../../../utils/tabScopedModal";
import { FrpClient } from "./FrpClient";
import { FrpServer } from "./FrpServer";
import { preview, type ClientConfig, type ServerConfig } from "./model";
import shared from "../../AppStorePanel.module.css";
import styles from "./Frp.module.css";

type FrpRole = "frps" | "frpc";
export type EditProps<T> = {
  config?: T;
  running: boolean;
  locked: boolean;
  saving: boolean;
  save: (config: T) => Promise<void>;
};

export function FrpManager(props: AppManagerProps) {
  const { entry, status, refresh, close } = props;
  const [role, setRole] = useState<FrpRole>("frps");
  const [dialog, setDialog] = useState<"preview" | "logs">();
  const [dirty, setDirty] = useState(false);
  const [reset, setReset] = useState(0);
  const controller = useAppManager(props, role, dialog === "logs");
  const { pending, alert, info, running, busy, blocked, baseline } = controller;
  useStoreMenuGuard(!!pending, dirty);
  const server = role === "frps";
  const title = server ? tr("服务端 frps") : tr("客户端 frpc");
  const active = useWorkspaceActive();
  const Icon = entry.icon;
  const value = useMemo(() => {
    if (!baseline?.text) return undefined;
    try { return JSON.parse(baseline.text); } catch { return null; }
  }, [baseline]);

  // A failed login may outlive systemd's startup check. Recheck once while
  // visible without polling a background workspace or replacing a draft.
  useEffect(() => {
    if (!active || server || !running || pending || dialog) return;
    const timer = window.setTimeout(() => { void refresh(); }, 15000);
    return () => window.clearTimeout(timer);
  }, [active, server, running, pending, dialog, refresh]);

  function discard(next: () => void) {
    controller.confirmDiscard(dirty, () => {
      if (dirty) setReset(n => n + 1);
      setDirty(false);
      controller.setIssue("");
      next();
    });
  }

  async function save(next: ServerConfig | ClientConfig) {
    await controller.submit("apply", JSON.stringify(next, null, 2));
    setDirty(false);
  }

  const edit = { running, locked: controller.editLocked, saving: pending === "apply", save };
  return <section className={shared.manager + " " + styles.frame}>
    <div className={shared.line}>
      <Button type="text" disabled={!!pending} icon={<ArrowLeft size={16} />} onClick={() => discard(close)}>{tr("应用商店")}</Button>
    </div>
    <div className={styles.bar}>
      <div className={shared.line}>
        <span className={shared.icon}><Icon size={22} /></span>
        <Typography.Title level={4} style={{ margin: 0 }}>{props.app.name}</Typography.Title>
        <span className={shared.meta}>v{status.version}</span>
      </div>
      <Space wrap>
        <Button icon={<FileCode2 size={15} />} disabled={!value || !!pending} onClick={() => setDialog("preview")}>{tr("配置预览")}</Button>
        <Button icon={<List size={16} />} disabled={blocked} onClick={() => setDialog("logs")}>{tr("运行日志")}</Button>
        <Tooltip title={tr("更多应用操作")}>
          <Dropdown trigger={["click"]} menu={{ items: [
            { key: "reload", icon: <RefreshCw size={15} />, label: tr("刷新状态和配置"), disabled: busy,
              onClick: () => discard(controller.reload) },
            { key: "remove", icon: <Trash2 size={15} />, danger: true, disabled: controller.removeLocked || dirty,
              label: status.state === "running" ? tr("停止两端后可卸载") : tr("卸载 frp"), onClick: () => controller.confirmRemove(tr("移除服务端和客户端的服务与程序文件，保留两端的配置和 Token。")) },
          ] }}>
            <Button icon={<Ellipsis size={16} />} aria-label={tr("更多应用操作")} />
          </Dropdown>
        </Tooltip>
      </Space>
    </div>
    <div className={styles.toolbar}>
      <Tabs activeKey={role} onChange={key => discard(() => setRole(key as FrpRole))}
        items={[
          { key: "frps", disabled: !!pending, label: <Space><Server size={15} />{tr("服务端 frps")}</Space> },
          { key: "frpc", disabled: !!pending, label: <Space><Monitor size={15} />{tr("客户端 frpc")}</Space> },
        ]} />
      {info && <div className={shared.line}>
        <span className={styles.state} data-state={info.state}>{serviceLabel(info)}</span>
        <ServiceControls controller={controller} dirty={dirty} title={title} restart
          bootLabel={tr("{0} 开机启动", role)} bootClassName={styles.boot}
          interrupt={tr("此操作会中断{0}。", server ? tr("连接到此服务端的所有隧道") : tr("当前客户端的所有隧道"))} />
      </div>}
    </div>
    {alert && <Alert showIcon type="error" title={alert} action={!baseline && controller.config.error &&
      <Button size="small" disabled={busy} onClick={controller.reload}>{tr("重试")}</Button>} />}
    {!baseline ? controller.config.loading && <PanelLoading layout="details" label={tr("正在读取服务配置")}
      startedAt={controller.config.startedAt} stopWaiting={controller.config.stopWaiting} /> : value === null ? <Alert showIcon type="error" title={tr("无法解析 frp 配置，请刷新后重试。")} /> : server
      ? <FrpServer key={baseline.revision + "/" + reset} {...edit} config={value} dirty={dirty} setDirty={setDirty} />
      : <FrpClient {...edit} config={value} />}
    <ScopedModal open={!!dialog} width={720} footer={null} onCancel={() => setDialog(undefined)}
      title={`${title} · ${dialog === "logs" ? tr("运行日志") : tr("配置预览")}`}>
      {dialog === "logs" ? <ServiceLogs logs={controller.logs} /> : value && <>
        <Typography.Text type="secondary">{tr("已保存的")} {role}{tr(".json · 认证 Token 已隐藏")}</Typography.Text>
        <pre className={shared.log}>{preview(value)}</pre>
      </>}
    </ScopedModal>
  </section>;
}
