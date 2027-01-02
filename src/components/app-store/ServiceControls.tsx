import { tr } from "../../i18n";
import { Button, Switch } from "antd";
import { PanelData } from "../PanelData";
import { Play, RefreshCw, Square } from "lucide-react";
import { useScopedModal } from "../../utils/tabScopedModal";
import type { AppController } from "./useAppManager";
import styles from "./AppStorePanel.module.css";

type Props = {
  controller: AppController;
  dirty: boolean;
  title: string;
  interrupt?: string;
  restart?: boolean;
  bootLabel?: string;
  bootClassName?: string;
};

export function ServiceControls({ controller, title, interrupt, dirty, restart, bootLabel, bootClassName }: Props) {
  const modal = useScopedModal();
  const { info, pending, running, locked, control } = controller;
  if (!info) return null;
  function confirm(type: "stop" | "restart") {
    const label = type === "stop" ? tr("停止") : tr("重启");
    modal.confirm({ title: type === "stop" ? tr("停止 {0}？", title) : tr("重启 {0}？", title), content: interrupt ?? tr("现有连接会断开，配置将保留。"),
      okText: label, cancelText: tr("取消"), okButtonProps: { danger: type === "stop" }, onOk: () => control(type) });
  }
  return <>
    <span className={bootClassName ?? styles.descriptionText}>{tr("开机启动")}</span>
    <Switch size="small" aria-label={bootLabel ?? tr("开机启动")} checked={info.boot}
      loading={pending === "enable" || pending === "disable"} disabled={locked || dirty || (!info.configured && !info.boot)}
      onChange={value => void control(value ? "enable" : "disable")} />
    {restart && running && <Button icon={<RefreshCw size={14} />} disabled={locked || dirty} loading={pending === "restart"}
      onClick={() => confirm("restart")}>{tr("重启")}</Button>}
    <Button type={running ? "default" : "primary"} icon={running ? <Square size={14} /> : <Play size={14} />}
      disabled={locked || dirty || (!running && !info.configured)} loading={pending === "start" || pending === "stop"}
      onClick={() => running ? confirm("stop") : void control("start")}>{running ? tr("停止") : tr("启动")}</Button>
  </>;
}

export function ServiceLogs({ logs }: Pick<AppController, "logs">) {
  return <>
    <div className={styles.header}><span className={styles.meta}>{tr("最近 100 条")}</span>
      <Button loading={logs.loading} icon={<RefreshCw size={15} />} onClick={() => void logs.refresh()}>{tr("刷新")}</Button>
    </div>
    <PanelData state={logs} layout="editor" label={tr("正在读取日志")}>
      <pre className={styles.log}>{logs.data?.text || tr("暂无日志")}</pre>
    </PanelData>
  </>;
}
