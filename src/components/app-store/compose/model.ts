import { Channel, invoke } from "@tauri-apps/api/core";
import type { ConnectionPayload, SiteCertsWebsiteRecord } from "../../../types";
import { withWebsiteUrl } from "../../../utils/siteWebsites";
import { dockerRequirement, type DockerEngine } from "../../docker/engine";
import type { StoreApp } from "../store";
import type { Binding } from "./binding";
import type { DatabaseOperation, DatabaseResult } from "./database";

export const syncId = "compose-star-ssh-sync";
export const registrationWarning = "服务开放注册，任何能访问的人都可以创建账号。请先限制访问来源。";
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
  | { type: "rebind"; instance: string; previous: Binding; binding: Binding };
export type ComposeProgress = { label: string; percent: number };

export function composeAction(connection: ConnectionPayload, id: StoreApp["id"], revision: number,
  request: Request, progress = new Channel<ComposeProgress>()) {
  return invoke<ComposeStatus>("app_store_compose", { connection, id, revision, request, progress });
}

const requirementLabels = {
  install: "安装 Docker", start: "启动 Docker", compose: "补装 Compose", blocked: "检查 Docker",
};
const statusLabels = {
  volumeMissing: "数据卷缺失",
  pending: "监听设置待确认",
  missing: "未安装", healthy: "运行中", starting: "启动中", unhealthy: "健康检查异常", stopped: "已停止", none: "状态未知",
};
export function composeCard(status: ComposeStatus) {
  const need = dockerRequirement(status.engine, "compose");
  if (need !== "ready") return { label: "等待 Docker", button: requirementLabels[need], need };
  if (status.blocked) return { label: "不可用", button: "安装", need };
  if (status.state === "volumeMissing") return { label: statusLabels.volumeMissing, button: "清理记录", need };
  return {
    label: status.retained ? "已保留数据" : statusLabels[status.state],
    button: status.installed ? "管理" : status.retained ? "重新安装" : "安装",
    need,
  };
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
