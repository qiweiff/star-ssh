import { invoke } from "@tauri-apps/api/core";
import { ArrowDownToLine, Box, Cloud, Container, Globe2, Network, Package, Split, Waypoints, type LucideIcon } from "lucide-react";
import { databaseIcons } from "./compose/database";
import { syncId } from "./compose/model";
import type { ComponentType } from "react";
import type { ConnectionPayload, SiteCertsNginxStatus } from "../../types";
import { packageLabel, packageAction, type BuiltinId, type CatalogAppId, type PackageStatus, type StoreApp, type WorkspaceAppId } from "./store";
import { dockerCard, readDockerEngine } from "../docker/engine";
import type { InstallDetails } from "./CatalogInstaller";
import type { AppManagerProps } from "./useAppManager";
import { FrpManager } from "./apps/frp/FrpManager";
import { XrayEditor } from "./apps/xray/XrayEditor";
import { configWarnings, describeChanges } from "./apps/xray/model";
import { logWarning } from "./apps/xray/warnings";

export type EditorProps = {
  connection: ConnectionPayload;
  version?: string;
  text: string;
  dirty: boolean;
  locked: boolean;
  page: string;
  change: (text: string) => void;
  navigate: (page: string) => void;
  openJSON: () => void;
};

export type AppDefinition = {
  icon: LucideIcon;
  category: string;
  kind: "service" | "tool";
  details: (app: StoreApp, status: PackageStatus) => InstallDetails;
  manager?: ComponentType<AppManagerProps>;
  editor?: {
    component: ComponentType<EditorProps>;
    tabs: { key: string; label: string; icon: LucideIcon }[];
    describe: (before: string, after: string) => string[];
    warnings?: (text: string, context: { original: string; review: boolean; version: string }) => string[];
    logWarning?: (text: string) => string | undefined;
  };
};

const xray: AppDefinition = {
  icon: Network, category: "网络工具", kind: "service",
  editor: {
    component: XrayEditor, describe: describeChanges, warnings: configWarnings,
    logWarning,
    tabs: [
      { key: "inbounds", label: "入站管理", icon: ArrowDownToLine },
      { key: "routes", label: "路由规则", icon: Split },
    ],
  },
  details: (_, status) => ({
    source: "XTLS / Xray-core · 本机校验后上传",
    service: "star-ssh-xray.service · systemd 临时用户",
    notice: (status.state === "running"
      ? "切换版本会重启服务并中断现有连接。新版本启动失败时将尝试恢复旧版本。"
      : "安装后保持停止，不修改系统防火墙。已有配置会先校验并保留。")
      + (status.services.xray?.configured ? "请先核对出站规则。26.11.9 只读取 finalRules，26.12.22 优先读取 firewall。" : ""),
    success: status.services.xray?.configured ? undefined : "安装成功，打开管理页面添加入站或导入 JSON",
  }),
};

const tool: AppDefinition = {
  icon: Package, category: "命令行工具", kind: "tool",
  details: (app, status) => ({
    source: `GitHub · ${app.repository}`,
    service: "独立程序，不注册系统服务",
    notice: `仅安装到 ${status.dir}/active，不自动运行，不修改 PATH。`,
  }),
};

type WorkspaceDefinition = {
  icon: LucideIcon;
  category: string;
  kind: "workspace";
  id: WorkspaceAppId;
  load: (connection: ConnectionPayload) => Promise<{
    installed: boolean; running: boolean; version: string; label: string; button?: string;
  }>;
};

const nginx: WorkspaceDefinition = {
  icon: Globe2, category: "网站服务", kind: "workspace", id: "nginx",
  async load(connection: ConnectionPayload) {
    const s = await invoke<SiteCertsNginxStatus>("site_certs_nginx_status", { request: { connection } });
    return {
      installed: s.installed, running: s.running, version: s.version || "内置版 · 官方源 · 独立版",
      label: s.running ? "运行中" : s.installed ? "已停止" : "未由 StarSSH 管理",
    };
  },
};

const docker: WorkspaceDefinition = {
  icon: Container, category: "容器引擎", kind: "workspace", id: "docker",
  async load(connection) {
    return dockerCard(await readDockerEngine(connection));
  },
};

const frp: AppDefinition = {
  icon: Waypoints, category: "内网穿透", kind: "service", manager: FrpManager,
  details: (_, status) => ({
    source: "fatedier / frp · 本机校验后上传",
    service: "star-ssh-frps 和 star-ssh-frpc · 独立 systemd 服务",
    notice: status.version ? "切换版本前请停止两端服务。已有配置会先校验并保留。"
      : "同时安装服务端和客户端，均默认停止。按需手动配置并启动，不修改防火墙。",
  }),
};

const registry = { nginx, xray, frp, docker } satisfies Record<BuiltinId, AppDefinition | WorkspaceDefinition>;
export function definition(id: StoreApp["id"]) {
  return Object.prototype.hasOwnProperty.call(registry, id) ? registry[id as keyof typeof registry] : tool;
}

export function storeIcon(app: StoreApp) {
  if (!app.compose) return definition(app.id).icon;
  if (app.compose.database) return databaseIcons[app.compose.database];
  return app.id === syncId ? Cloud : Box;
}

export async function readCard(connection: ConnectionPayload, id: StoreApp["id"]) {
  const entry = definition(id);
  if (entry.kind === "workspace") return { ...await entry.load(connection), status: undefined };
  const status = await packageAction<PackageStatus>(connection, id as CatalogAppId, { type: "status" });
  const installed = !!(status.version || status.external);
  return {
    status, installed, version: status.version, running: status.state === "running",
    label: entry.kind === "tool" && !status.blocked ? installed ? "已安装" : "未安装" : packageLabel(status),
  };
}
