import { tr } from "../i18n";
import { Alert, Button, Empty } from "antd";
import type { ReactNode } from "react";
import type { PanelDataStatus } from "../hooks/usePanelData";
import { LoadingStatus, PanelLoading, type LoadingLayout } from "./Loading";
import styles from "./PanelData.module.css";

export { PanelLoading } from "./Loading";

export function PanelEmpty({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={children}>{action}</Empty>;
}

export function PanelDataError({
  error, loaded, onRetry, title, stopped,
}: {
  error?: ReactNode;
  loaded: boolean;
  onRetry?: () => void;
  title?: string;
  stopped?: boolean;
}) {
  return (
    <Alert
      className={styles.error}
      type={stopped ? "info" : loaded ? "warning" : "error"}
      showIcon
      title={title ?? (stopped ? tr("已停止等待") : loaded ? tr("刷新失败，显示上次数据") : tr("加载失败"))}
      description={error}
      action={onRetry && <Button size="small" onClick={onRetry}>{tr("重试")}</Button>}
    />
  );
}

export function PanelData({
  state, empty, children, retryDisabled, ...loading
}: LoadingLayout & {
  state: PanelDataStatus;
  retryDisabled?: boolean;
  empty?: string;
  children: ReactNode;
}) {
  if (!state.loaded && !state.error) {
    return state.loading ? <PanelLoading {...loading} startedAt={state.startedAt} stopWaiting={state.stopWaiting} /> : null;
  }
  return (
    <>
      {state.loading && <LoadingStatus label={tr("正在刷新")} delayed
        startedAt={state.startedAt} stopWaiting={state.stopWaiting} />}
      {state.error && (
        <PanelDataError stopped={state.stopped} loaded={state.loaded} onRetry={retryDisabled ? undefined : () => void state.refresh()}
          error={state.stopped ? state.loaded ? tr("显示上次数据") : undefined : state.error} />
      )}
      {state.loaded && (empty ? <PanelEmpty>{empty}</PanelEmpty> : children)}
    </>
  );
}
