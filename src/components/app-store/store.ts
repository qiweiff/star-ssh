import { invoke } from "@tauri-apps/api/core";
import type { ConnectionPayload } from "../../types";

export type StoreApp = {
  id: "xray" | "nginx";
  name: string;
  description: string;
  releases: { version: string }[];
};

export type Catalog = {
  revision: number;
  apps: StoreApp[];
  warning?: string;
};

export type XrayStatus = {
  arch: string;
  dir: string;
  version: string;
  configured: boolean;
  external: boolean;
  blocked?: string;
  state: "running" | "stopped" | "starting" | "stopping" | "failed";
  boot: boolean;
};

export type StoreAction =
  | { type: "status" | "read" | "logs" | "start" | "stop" | "enable" | "disable" | "uninstall" }
  | { type: "config"; text: string }
  | { type: "install"; arch: string; version: string; revision: number; expected: string };

export function storeAction<T = void>(connection: ConnectionPayload, action: StoreAction) {
  return invoke<T>("app_store_action", { connection, action });
}

export function loadCatalog(refresh: boolean) {
  return invoke<Catalog>("app_store_catalog", { refresh });
}

export function xrayLabel(status: XrayStatus) {
  if (status.external) return "外部安装";
  if (status.blocked) return "不可用";
  if (!status.version) return status.configured ? "已保留配置" : "未安装";
  if (!status.configured && status.state === "stopped") return "待配置";
  return { running: "运行中", stopped: "已停止", starting: "启动中", stopping: "正在停止", failed: "启动失败" }[status.state];
}

export function newerVersion(available: string, installed: string) {
  if (!installed) return false;
  const parts = installed.split(".").map(Number);
  for (const [index, value] of available.split(".").map(Number).entries()) {
    if (value !== parts[index]) return value > parts[index];
  }
  return false;
}
