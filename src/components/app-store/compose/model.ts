import { mark, tr } from "../../../i18n";
import { Channel, invoke } from "@tauri-apps/api/core";
import type { ConnectionPayload, SiteCertsWebsiteRecord } from "../../../types";
import { withWebsiteUrl } from "../../../utils/siteWebsites";
import { dockerRequirement, type DockerEngine } from "../../docker/engine";
import type { StoreApp } from "../store";
import { sameBinding, type Binding } from "./binding";
import type { DatabaseOperation, DatabaseResult } from "./database";

export const syncId = "compose-star-ssh-sync";
type VersionChange = { from: string; to: string; running: boolean };
export type UpgradePlan = VersionChange & { instance: string; previous: Binding; revision: number; recovery: boolean };
export const registrationWarning = () => tr("服务开放注册，任何能访问的人都可以创建账号。请先限制访问来源。");
export type ComposeStatus = {
  database?: DatabaseResult;
  engine: DockerEngine;
  state: "missing" | "healthy" | "starting" | "unhealthy" | "stopped" | "none" | "pending" | "volumeMissing";
  installed: boolean;
  retained: boolean;
  dir: string;
  volume: string;
  instance?: string;
  binding?: Binding;
  rollback?: { binding: Binding; attempt: Binding; running: boolean };
  pendingUpgrade?: VersionChange;
  updateTag?: string;
  containerPort?: number;
  network?: string;
  tag?: string;
  blocked?: string;
  logs?: string;
};

export type Control = "start" | "stop" | "restart" | "uninstall" | "logs";
type Request = { type: "status" } | { type: "install"; binding: Binding }
  | { type: "deleteVolume" | "clearVolumeRecord"; instance: string; confirm: string }
  | { type: "database"; instance: string; operation: DatabaseOperation }
  | { type: Exclude<Control, "start" | "restart">; instance: string }
  | { type: "start" | "restart"; instance: string; previous: Binding }
  | { type: "recover"; instance: string; rollback: NonNullable<ComposeStatus["rollback"]> }
  | { type: "upgrade"; instance: string; fromTag: string; previous: Binding; running: boolean }
  | { type: "recoverUpgrade"; instance: string; pendingUpgrade: VersionChange }
  | { type: "rebind"; instance: string; previous: Binding; binding: Binding };
export type ComposeProgress = { label: string; percent: number };

export function composeAction(connection: ConnectionPayload, id: StoreApp["id"], revision: number,
  request: Request, progress = new Channel<ComposeProgress>()) {
  return invoke<ComposeStatus>("app_store_compose", { connection, id, revision, request, progress });
}

const requirementLabels = {
  get install() { return tr("安装 Docker"); }, get start() { return tr("启动 Docker"); }, get compose() { return tr("补装 Compose"); }, get blocked() { return tr("检查 Docker"); },
};
const statusLabels = {
  volumeMissing: mark("数据卷缺失"),
  pending: mark("监听设置待确认"),
  missing: mark("未安装"), healthy: mark("运行中"), starting: mark("启动中"), unhealthy: mark("健康检查异常"), stopped: mark("已停止"), none: mark("状态未知"),
};
export function composeCard(status: ComposeStatus) {
  const need = dockerRequirement(status.engine, "compose");
  if (need !== "ready") return { label: mark("等待 Docker"), button: requirementLabels[need], need };
  if (status.blocked) return { label: mark("不可用"), button: tr("安装"), need };
  if (status.state === "volumeMissing") return { label: statusLabels.volumeMissing, button: tr("清理记录"), need };
  if (status.state === "pending" && status.pendingUpgrade) return { label: mark("更新未完成"), button: tr("管理"), need };
  return {
    label: status.retained ? mark("已保留数据") : statusLabels[status.state],
    button: status.installed ? tr("管理") : status.retained ? tr("重新安装") : tr("安装"),
    need,
  };
}

export function composeVersion(status: ComposeStatus | undefined, fallback: string) {
  const pending = status?.pendingUpgrade;
  return pending ? `${pending.from} → ${pending.to}` : status?.tag || fallback;
}

// The helper checks release ordering and compatibility. Only offer its target
// when it matches the verified catalog currently shown in this workspace.
export function composeUpgrade(status: ComposeStatus | undefined, tag: string, revision: number): UpgradePlan | undefined {
  if (!status?.installed || !status.instance || !status.binding || status.retained || status.blocked ||
      status.rollback || dockerRequirement(status.engine, "compose") !== "ready") return;
  const base = { instance: status.instance, previous: status.binding, revision };
  if (status.pendingUpgrade) {
    if (status.state === "pending") return { ...base, ...status.pendingUpgrade, recovery: true };
    return;
  }
  if (!status.tag || !tag || status.updateTag !== tag || status.tag === tag ||
      (status.state !== "healthy" && status.state !== "stopped")) return;
  return { ...base, from: status.tag, to: tag, running: status.state === "healthy", recovery: false };
}

export function upgradeRequest(plan: UpgradePlan, current: UpgradePlan | undefined): Request | undefined {
  const { from, to, running, instance, previous, recovery, revision } = plan;
  if (!current || current.revision !== revision || current.instance !== instance || current.recovery !== recovery ||
      current.from !== from || current.to !== to || current.running !== running || !sameBinding(previous, current.previous)) return;
  return recovery
    ? { type: "recoverUpgrade", instance, pendingUpgrade: { from, to, running } }
    : { type: "upgrade", instance, fromTag: from, previous, running };
}

export function retainedVolume(status: ComposeStatus) {
  if (status.installed || !status.retained || !status.instance || !status.volume ||
      status.blocked || dockerRequirement(status.engine, "compose") !== "ready") return;
  if (status.state !== "volumeMissing" && status.state !== "missing") return;
  return {
    instance: status.instance, volume: status.volume,
    type: status.state === "volumeMissing" ? "clearVolumeRecord" as const : "deleteVolume" as const,
  };
}

export function websitesForTarget(websites: SiteCertsWebsiteRecord[], target: string) {
  return websites.filter(w => w.type === "proxy" && w.backendMode === "direct" && w.backendProtocol === "http" &&
    w.enabled && w.httpsEnabled && w.target === target)
    .map(w => publicOrigin(withWebsiteUrl(w).primaryUrl ?? "")).filter((url): url is string => !!url);
}

// The browser runs on another machine. Never offer the remote loopback endpoint as the sync server.
export function publicOrigin(input: string) {
  const text = input.trim();
  if (!text || /[\\@?#\s]/.test(text) || !/^(?:https:\/\/)?[^/]+\/?$/i.test(text)) return;
  try {
    const url = new URL(/^https:\/\//i.test(text) ? text : "https://" + text);
    const host = url.hostname.replace(/\.$/, "");
    if (url.protocol !== "https:" || url.port === "0" || !host || host.includes("*") ||
        /(^|\.)localhost$/.test(host) || /^(127\.|0\.0\.0\.0$|\[::1?\]$|\[::ffff:(7f[0-9a-f]{2}:|0:0\]$))/.test(host)) return;
    return url.origin;
  } catch { return; }
}
