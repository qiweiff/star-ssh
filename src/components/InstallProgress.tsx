import { useRef, useState } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import type { ConnectionPayload, NginxChoice, SiteCertsNginxStatus } from "../types";
import type { CatalogAppId } from "./app-store/store";
import styles from "./InstallProgress.module.css";

const labels = {
  checking: "正在检查安装状态",
  preparing: "正在准备安装包",
  downloading: "正在下载安装包",
  verifying: "正在校验安装包",
  preparingServer: "正在准备服务器",
  uploading: "正在上传到服务器",
  installing: "正在服务器上安装",
  refreshing: "正在刷新安装状态",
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
    if (active.current) throw new Error("正在安装，请稍候。");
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
  const { stage, percent } = step;
  const label = step.stage === "custom" ? step.label : labels[step.stage];
  return (
    <div className={styles.progress}>
      <div className={styles.caption}>
        <span aria-live="polite">{label}{version && <span className={styles.version}> · v{version}</span>}</span>
        {percent != null && <span className={styles.percent}>{percent}%</span>}
      </div>
      <div className={styles.track} role="progressbar" aria-label={label} aria-valuenow={percent ?? undefined}>
        <span key={stage} className={percent == null ? styles.indeterminate : styles.fill}
          style={percent == null ? undefined : { width: `${percent}%` }} />
      </div>
    </div>
  );
}
