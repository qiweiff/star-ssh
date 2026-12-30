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
    const label = type === "stop" ? "停止" : "重启";
    modal.confirm({ title: `${label}${title}？`, content: interrupt ?? "现有连接会断开，配置将保留。",
      okText: label, cancelText: "取消", okButtonProps: { danger: type === "stop" }, onOk: () => control(type) });
  }
  return <>
    <span className={bootClassName ?? styles.descriptionText}>开机启动</span>
    <Switch size="small" aria-label={bootLabel ?? "开机启动"} checked={info.boot}
      loading={pending === "enable" || pending === "disable"} disabled={locked || dirty || (!info.configured && !info.boot)}
      onChange={value => void control(value ? "enable" : "disable")} />
    {restart && running && <Button icon={<RefreshCw size={14} />} disabled={locked || dirty} loading={pending === "restart"}
      onClick={() => confirm("restart")}>重启</Button>}
    <Button type={running ? "default" : "primary"} icon={running ? <Square size={14} /> : <Play size={14} />}
      disabled={locked || dirty || (!running && !info.configured)} loading={pending === "start" || pending === "stop"}
      onClick={() => running ? confirm("stop") : void control("start")}>{running ? "停止" : "启动"}</Button>
  </>;
}

export function ServiceLogs({ logs }: Pick<AppController, "logs">) {
  return <>
    <div className={styles.header}><span className={styles.meta}>最近 100 条</span>
      <Button loading={logs.loading} icon={<RefreshCw size={15} />} onClick={() => void logs.refresh()}>刷新</Button>
    </div>
    <PanelData state={logs} layout="editor" label="正在读取日志">
      <pre className={styles.log}>{logs.data?.text || "暂无日志"}</pre>
    </PanelData>
  </>;
}
