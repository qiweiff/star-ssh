import { localizeMessage, mark, tr } from "../../i18n";
import { useCallback, useRef, useState } from "react";
import { App } from "antd";
import type { ConnectionPayload } from "../../types";
import { usePanelData } from "../../hooks/usePanelData";
import { useStoreIssue } from "./useStoreIssue";
import { connectionTarget } from "../../utils/terminalSessions";
import { useScopedModal } from "../../utils/tabScopedModal";
import type { AppDefinition } from "./registry";
import { packageAction, serviceAction, type CatalogAppId, type ConfigSnapshot, type PackageStatus, type StoreApp } from "./store";

export type AppManagerProps = {
  app: StoreApp & { id: CatalogAppId };
  entry: AppDefinition;
  connection: ConnectionPayload;
  status: PackageStatus;
  loading: boolean;
  error?: string;
  refresh: () => Promise<void>;
  close: () => void;
};

type Control = "start" | "restart" | "stop" | "enable" | "disable";
type Operation = Control | "uninstall" | "validate" | "apply" | "import";

export function useAppManager(props: AppManagerProps, service: string | undefined, showLogs: boolean) {
  const { app: { id, name }, connection, status, loading, error, refresh, close } = props;
  const modal = useScopedModal();
  const { message } = App.useApp();
  const [pending, setPending] = useState<Operation>();
  const [issue, setIssue] = useStoreIssue();
  const executing = useRef(false);
  const info = service ? status.services[service] : undefined;
  // Keep the original revision when another terminal opens on this host.
  // Changing services invalidates both reads, including late responses.
  const scope = service && JSON.stringify([connectionTarget(connection), id, service]);
  const config = usePanelData(scope, useCallback(() =>
    serviceAction<ConfigSnapshot>(connection, id, service!, { type: "read" }), [connection, id, service]));
  const logs = usePanelData(showLogs ? scope : undefined, useCallback(() =>
    serviceAction<{ text: string }>(connection, id, service!, { type: "logs" }), [connection, id, service]));
  const baseline = config.data;
  const busy = !!pending || loading || config.loading;
  const blocked = busy || !!error || !!status.blocked || !status.version || (!!service && !info);
  const locked = blocked || info?.state === "starting" || info?.state === "stopping";
  const running = info?.state === "running";
  const outdated = !!baseline && baseline.state !== info?.state;
  const editLocked = locked || !baseline || !!config.error || outdated;
  const removeLocked = blocked || !["stopped", "failed"].includes(status.state);
  const alert = issue || error || (status.blocked && localizeMessage(status.blocked)) || config.error || (outdated && tr("服务状态已改变，请重新读取后再试。"));

  function confirmDiscard(dirty: boolean, next: () => void) {
    if (!dirty) return next();
    modal.confirm({ title: tr("放弃尚未应用的更改？"), content: tr("当前草稿将丢失，服务器配置不变。"),
      okText: tr("放弃更改"), okButtonProps: { danger: true }, cancelText: tr("继续编辑"), onOk: next });
  }

  function reload() {
    setIssue();
    void refresh();
    void config.refresh();
    if (showLogs) void logs.refresh();
  }

  async function perform(type: Operation, task: () => Promise<void>) {
    if (executing.current) throw new Error(mark("请等待当前操作完成"));
    executing.current = true;
    setPending(type);
    setIssue();
    try {
      await task();
    } finally {
      try {
        if (type !== "import" && type !== "validate") await refresh();
      } finally {
        executing.current = false;
        setPending(undefined);
      }
    }
  }

  function control(type: Control | "uninstall") {
    return perform(type, async () => {
      if (type === "uninstall") {
        await packageAction(connection, id, { type });
        close();
        message.success(service ? tr("已卸载，原配置已保留") : tr("工具已卸载"));
        return;
      }
      if (!service) throw new Error(mark("请先选择服务"));
      await serviceAction(connection, id, service, { type });
      if (type !== "enable" && type !== "disable") await config.refresh();
      if (showLogs) await logs.refresh();
    }).catch(reason => setIssue(reason));
  }

  function confirmRemove(content?: string) {
    modal.confirm({ title: tr("卸载 {0}？", name),
      content: content ?? (service ? tr("将移除程序及系统服务，保留配置文件以便重新安装。") : tr("将删除此商店安装的可执行文件。")),
      okText: tr("卸载"), okButtonProps: { danger: true }, cancelText: tr("取消"), onOk: () => control("uninstall") });
  }

  // Both JSON drafts and specialized forms submit the revision they loaded.
  // Callers keep their draft and decide where to display a rejected save.
  function submit(type: "validate" | "apply", text: string) {
    return perform(type, async () => {
      if (!service || !baseline || editLocked) throw new Error(mark("请重新读取服务状态和配置后再试"));
      const action = { type, text, expected: baseline.revision };
      if (type === "validate") {
        await serviceAction(connection, id, service, action);
        return;
      }
      const saved = await serviceAction<ConfigSnapshot>(connection, id, service, action);
      config.setData(saved);
      message.success(saved.state === "running" ? tr("配置已应用，服务已重启") : tr("配置已保存，可手动启动服务"));
      if (showLogs) await logs.refresh();
    });
  }

  return { info, baseline, logs, pending, busy, blocked, locked, editLocked, removeLocked, running,
    alert, setIssue, reload, confirmDiscard, confirmRemove, control, perform, submit, config };
}

export type AppController = ReturnType<typeof useAppManager>;
