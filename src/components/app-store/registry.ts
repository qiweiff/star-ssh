import { invoke } from "@tauri-apps/api/core";
import { ArrowDownToLine, Globe2, Network, Package, Split, type LucideIcon } from "lucide-react";
import type { ComponentType } from "react";
import type { ConnectionPayload, SiteCertsNginxStatus } from "../../types";
import { serviceLabel, storeAction, type CatalogAppId, type ServiceStatus, type StoreApp } from "./store";
import type { InstallDetails } from "./CatalogInstaller";
import { XrayEditor } from "./apps/xray/XrayEditor";
import { configWarnings, describeChanges } from "./apps/xray/model";

export type EditorProps = {
  connection: ConnectionPayload;
  text: string;
  dirty: boolean;
  locked: boolean;
  page: string;
  change: (text: string) => void;
  navigate: (page: string) => void;
  openJSON: () => void;
};

export type ServiceDefinition = {
  icon: LucideIcon;
  category: string;
  kind: "service" | "tool";
  details: (app: StoreApp, status: ServiceStatus) => InstallDetails;
  editor?: {
    component: ComponentType<EditorProps>;
    tabs: { key: string; label: string; icon: LucideIcon }[];
    describe: (before: string, after: string) => string[];
    warnings?: (text: string) => string[];
  };
};

const xray: ServiceDefinition = {
  icon: Network, category: "网络工具", kind: "service",
  editor: {
    component: XrayEditor, describe: describeChanges, warnings: configWarnings,
    tabs: [
      { key: "inbounds", label: "入站管理", icon: ArrowDownToLine },
      { key: "routes", label: "路由规则", icon: Split },
    ],
  },
  details: (_, status) => ({
    source: "XTLS / Xray-core · 本机校验后上传",
    service: "star-ssh-xray.service · systemd 临时用户",
    notice: status.state === "running"
      ? "切换版本会重启服务并中断现有连接。新版本启动失败时将尝试恢复旧版本。"
      : "安装后保持停止，不修改防火墙。已有配置会先校验并保留。",
    success: status.configured ? undefined : "安装成功，打开管理页面添加入站或导入 JSON",
  }),
};

const tool: ServiceDefinition = {
  icon: Package, category: "命令行工具", kind: "tool",
  details: (app, status) => ({
    source: `GitHub · ${app.repository}`,
    service: "独立程序，不注册系统服务",
    notice: `仅安装到 ${status.dir}/active，不自动运行，不修改 PATH。`,
  }),
};

const nginx = {
  icon: Globe2, category: "网站服务", kind: "workspace" as const,
  async load(connection: ConnectionPayload) {
    const s = await invoke<SiteCertsNginxStatus>("site_certs_nginx_status", { request: { connection } });
    return {
      installed: s.installed, running: s.running, version: s.version || "内置版 · 官方源 · 独立版",
      label: s.running ? "运行中" : s.installed ? "已停止" : "未由 StarSSH 管理",
    };
  },
  open: (openNginx: (install: boolean) => void, installed: boolean) => openNginx(!installed),
};

const registry = { nginx, xray };
export function definition(id: StoreApp["id"]) {
  return Object.prototype.hasOwnProperty.call(registry, id) ? registry[id as keyof typeof registry] : tool;
}

export async function readCard(connection: ConnectionPayload, id: StoreApp["id"]) {
  const entry = definition(id);
  if (entry.kind === "workspace") return { ...await entry.load(connection), status: undefined };
  const status = await storeAction<ServiceStatus>(connection, id as CatalogAppId, { type: "status" });
  const installed = !!(status.version || status.external);
  return {
    status, installed, version: status.version, running: status.state === "running",
    label: entry.kind === "tool" && !status.blocked ? installed ? "已安装" : "未安装" : serviceLabel(status),
  };
}
