import { localizeMessage, mark } from "../../i18n";
import { invoke } from "@tauri-apps/api/core";
import type { ConnectionPayload } from "../../types";
import manifest from "../../../helper/store-apps.json";

export type BuiltinId = keyof typeof manifest;
export type WorkspaceAppId = { [K in BuiltinId]: typeof manifest[K] extends { github: unknown } ? never : K }[BuiltinId];
export type CatalogAppId = Exclude<BuiltinId, WorkspaceAppId> | `tool-${string}`;
export type ComposeAppId = `compose-${string}`;
export type StoreProxy = { target: string; domain: string; httpsPort: number };
export type NginxRequest = { install: boolean; proxy?: StoreProxy };
export type ComposeTemplate = {
  image: string;
  tag: string;
  digest: string;
  port: number;
  dataPath: string;
  environment: Record<string, string>;
  healthPath?: string;
  database?: "redis" | "mysql" | "postgres";
};

function localSpec(id: CatalogAppId) {
  return Object.prototype.hasOwnProperty.call(manifest, id) ? manifest[id as BuiltinId] : undefined;
}

export function serviceIds(id: CatalogAppId): readonly string[] {
  return localSpec(id)?.services ?? [];
}

export function requiresStop(id: CatalogAppId) {
  const spec = localSpec(id);
  return !!spec?.services.length && !("liveUpgrade" in spec && spec.liveUpgrade && spec.services.length === 1);
}

export type StoreApp = {
  id: CatalogAppId | WorkspaceAppId | ComposeAppId;
  compose?: ComposeTemplate;
  name: string;
  description: string;
  repository?: string;
  releases: { version: string }[];
};

export type Catalog = {
  revision: number;
  apps: StoreApp[];
  warning?: string;
};

export type NativeStatus = {
  arch: string;
  dir: string;
  version: string;
  blocked?: string;
  state: "running" | "stopped" | "starting" | "stopping" | "failed";
};

export type ServiceStatus = {
  state: NativeStatus["state"];
  configured: boolean;
  boot: boolean;
};

export type PackageStatus = NativeStatus & {
  external: boolean;
  services: Record<string, ServiceStatus>;
};

type PackageAction = { type: "status" | "uninstall" };
export type ServiceAction =
  | { type: "read" | "logs" | "start" | "restart" | "stop" | "enable" | "disable" }
  | { type: "validate" | "apply"; text: string; expected: string };

export type ConfigSnapshot = { text: string; revision: string; state: ServiceStatus["state"] };

export function packageAction<T = void>(connection: ConnectionPayload, id: CatalogAppId, action: PackageAction) {
  return invoke<T>("app_store_action", { connection, id, action });
}

export function serviceAction<T = void>(connection: ConnectionPayload, id: CatalogAppId, service: string, action: ServiceAction) {
  return invoke<T>("app_store_action", { connection, id, service, action });
}

export function loadCatalog(refresh: boolean) {
  return invoke<Catalog>("app_store_catalog", { refresh });
}

export function packageLabel(status: PackageStatus) {
  if (status.external) return mark("外部安装");
  if (status.blocked) return mark("不可用");
  const configured = Object.values(status.services).some(s => s.configured);
  if (!status.version) return configured ? mark("已保留配置") : mark("未安装");
  return serviceLabelKey({ state: status.state, configured });
}

function serviceLabelKey(status: Pick<ServiceStatus, "state" | "configured">) {
  if (!status.configured && status.state === "stopped") return mark("待配置");
  return { running: mark("运行中"), stopped: mark("已停止"), starting: mark("启动中"), stopping: mark("正在停止"), failed: mark("启动失败") }[status.state];
}

export function serviceLabel(status: Pick<ServiceStatus, "state" | "configured">) {
  return localizeMessage(serviceLabelKey(status));
}

export function newerVersion(available: string, installed: string) {
  if (!installed) return false;
  const parts = installed.split(".").map(Number);
  for (const [index, value] of available.split(".").map(Number).entries()) {
    if (value !== parts[index]) return value > parts[index];
  }
  return false;
}
