import { Alert, Button, Empty, Spin } from "antd";
import type { ReactNode } from "react";
import type { PanelDataStatus } from "../hooks/usePanelData";
import styles from "./PanelData.module.css";

export function PanelLoading({ label = "正在加载数据" }: { label?: string }) {
  return <div className={styles.status} role="status"><Spin size="small" />{label}</div>;
}

export function PanelEmpty({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={children}>{action}</Empty>;
}

export function PanelDataError({
  error, loaded, onRetry, title,
}: {
  error: ReactNode;
  loaded: boolean;
  onRetry?: () => void;
  title?: string;
}) {
  return (
    <Alert
      className={styles.error}
      type={loaded ? "warning" : "error"}
      showIcon
      title={title ?? (loaded ? "刷新失败" : "加载失败")}
      description={error}
      action={onRetry && <Button size="small" onClick={onRetry}>重试</Button>}
    />
  );
}

export function PanelData({
  state, empty, children,
}: {
  state: PanelDataStatus;
  empty?: string;
  children: ReactNode;
}) {
  if (!state.loaded && !state.error) return <PanelLoading />;
  return (
    <>
      {state.error && (
        <PanelDataError error={state.error} loaded={state.loaded} onRetry={() => void state.refresh()} />
      )}
      {state.loaded && (empty ? <PanelEmpty>{empty}</PanelEmpty> : children)}
    </>
  );
}
