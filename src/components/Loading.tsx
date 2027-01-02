import { tr } from "../i18n";
import { useEffect, useState } from "react";
import { Button, Tooltip } from "antd";
import { CircleAlert, Loader2 } from "lucide-react";
import type { PanelDataStatus } from "../hooks/usePanelData";
import styles from "./Loading.module.css";

export function LoadingIcon({ size = 14 }: { size?: number }) {
  return <Loader2 size={size} aria-hidden="true" className={styles.icon} />;
}

export function SkeletonBar({ width, height }: { width: number | string; height?: number }) {
  return <span aria-hidden="true" className={styles.bar} style={{ width, height }} />;
}

type WaitProps = {
  label: string;
  startedAt?: number;
  stopWaiting?: () => void;
  delayed?: boolean;
};

const slowMs = 4000;

export function LoadingStatus({ label, startedAt, stopWaiting, delayed }: WaitProps) {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const start = startedAt ?? Date.now();
    setElapsed(0);
    const tick = () => setElapsed(Math.floor((Date.now() - start) / 1000));
    let timer: number | undefined;
    const delay = window.setTimeout(() => {
      tick();
      timer = window.setInterval(tick, 1000);
    }, Math.max(0, slowMs - (Date.now() - start)));
    return () => {
      window.clearTimeout(delay);
      window.clearInterval(timer);
    };
  }, [startedAt]);
  if (delayed && !elapsed) return null;
  return <span className={styles.status}>
    <span role="status">{label}</span>
    {elapsed > 0 && <>
      <span>{tr("{0} 秒", elapsed)}</span>
      {stopWaiting && <Button type="link" size="small" onClick={stopWaiting}>{tr("停止等待")}</Button>}
    </>}
  </span>;
}

// Use within a card heading when only part of the card depends on the read.
export function ReadStatus({ state, label }: { state: PanelDataStatus; label: string }) {
  if (state.loading) return <LoadingStatus label={state.loaded ? tr("正在刷新") : label}
    startedAt={state.startedAt} stopWaiting={state.stopWaiting} />;
  if (!state.error) return null;
  const message = state.stopped ? tr("已停止等待") : state.loaded ? tr("刷新失败，显示上次数据") : tr("读取失败");
  return <span className={styles.status}>
    <Tooltip title={state.error}>
      <span role="status" tabIndex={0} className={state.stopped ? undefined : styles.issue}>
        {!state.stopped && <CircleAlert size={14} aria-hidden="true" />}{message}
      </span>
    </Tooltip>
    <Button size="small" type="link" onClick={() => void state.refresh()}>{tr("重试")}</Button>
  </span>;
}

export type LoadingLayout = {
  layout?: "details" | "list" | "table" | "cards" | "editor";
  skeletonColumns?: readonly { title?: unknown; width?: number | string }[];
  label?: string;
};

const widths = [48, 72, 60, 53, 76];

export function PanelLoading({ layout = "details", skeletonColumns: columns, label = tr("正在加载数据"), startedAt, stopWaiting }:
  LoadingLayout & Pick<WaitProps, "startedAt" | "stopWaiting">) {
  const table = layout === "table" || !!columns;
  const cells = columns ?? [{}, {}, {}];
  return <div className={styles.placeholder} role="group" aria-busy="true" aria-label={label}>
    <LoadingStatus label={label} startedAt={startedAt} stopWaiting={stopWaiting} />
    {table ? <table aria-hidden="true" className={styles.table}>
      {columns && <thead><tr>{columns.map(({ title, width }, i) =>
        <th key={i} style={{ width }}>{typeof title === "string" ? title : <SkeletonBar width="42%" />}</th>)}</tr></thead>}
      <tbody>{widths.map((w, i) => <tr key={w}>{cells.map((_, j) =>
        <td key={j}><div className={styles.line}>
          {j === 0 && <SkeletonBar width={15} height={15} />}
          <SkeletonBar width={widths[(i + j * 2) % widths.length] + "%"} />
        </div></td>)}</tr>)}</tbody>
    </table> : <div className={styles[layout]} aria-hidden="true">
      {widths.map((width, i) => <div className={styles.line} key={i}>
        {layout === "details" && <SkeletonBar width={76} />}
        {layout === "list" && <SkeletonBar width={17} height={17} />}
        {layout === "cards" && <SkeletonBar width={42} height={42} />}
        <SkeletonBar width={width + "%"} />
      </div>)}
    </div>}
  </div>;
}
