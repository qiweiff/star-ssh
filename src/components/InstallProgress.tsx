import { localizeMessage, mark, tr } from "../i18n";
import { useRef, useState } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import type { ConnectionPayload, NginxChoice, SiteCertsNginxStatus } from "../types";
import type { CatalogAppId } from "./app-store/store";
import { TaskProgress } from "./TaskProgress";

const labels = {
  get checking() { return tr("正在检查安装状态"); },
  get preparing() { return tr("正在准备安装包"); },
  get downloading() { return tr("正在下载安装包"); },
  get verifying() { return tr("正在校验安装包"); },
  get preparingServer() { return tr("正在准备服务器"); },
  get uploading() { return tr("正在上传到服务器"); },
  get installing() { return tr("正在服务器上安装"); },
  get refreshing() { return tr("正在刷新安装状态"); },
};

type Step = ({ stage: keyof typeof labels } | { stage: "custom"; label: string }) & { percent?: number | null };

export type InstallChannel = Channel<Step>;
export type InstallStep = Step;

export type InstallRequest =
  | { app: "catalog"; id: CatalogAppId; arch: string; version: string; revision: number; expected: string }
  | { app: "nginx"; target: SiteCertsNginxStatus["target"]; choice: NginxChoice };

export function useAppInstaller() {
  const [progress, setProgress] = useState<Step>();
  const active = useRef(false);

  async function run<T, Event>(
    execute: (channel: Channel<Event>) => Promise<T>,
    toStep: (event: Event) => Step,
    refresh?: () => Promise<void>,
    initial: Step = { stage: "preparing" },
  ) {
    if (active.current) throw new Error(mark("正在安装，请稍候。"));
    const channel = new Channel<Event>(event => setProgress(toStep(event)));
    active.current = true;
    setProgress(initial);
    try {
      return await execute(channel);
    } finally {
      // A final IPC event may arrive after the command settles or a retry begins.
      channel.onmessage = () => {};
      try {
        if (refresh) {
          setProgress({ stage: "refreshing" });
          await refresh();
        }
      } finally {
        active.current = false;
        setProgress(undefined);
      }
    }
  }

  function install<T = void>(
    connection: ConnectionPayload, request: InstallRequest, refresh?: () => Promise<void>,
  ) {
    return run<T, Step>(progress => invoke<T>("app_store_install", { connection, request, progress }), step => step, refresh);
  }

  return { progress, install, run, busy: !!progress };
}

export function InstallProgress({ step, version }: { step: Step; version?: string }) {
  const label = step.stage === "custom" ? localizeMessage(step.label) : labels[step.stage];
  return <TaskProgress key={step.stage} label={label} percent={step.percent} detail={version && `v${version}`} />;
}
