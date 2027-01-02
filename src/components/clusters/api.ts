import { mark, tr } from "../../i18n";
import { invoke } from "@tauri-apps/api/core";
import type { ConnectionPayload, TerminalTab } from "../../types";
import { workspaceReadiness } from "../../utils/workspaceReadiness";

export type Role = "admin" | "operator" | "viewer";
export const roles = { get admin() { return tr("管理员"); }, get operator() { return tr("运维"); }, get viewer() { return tr("只读"); } };
export type ClusterUser = { name: string; publicKey: string; role: Role };
export type Address = { name: string; host: string; port: number };
export type ClusterNode = Address & { id: string; publicKey: string; hostKey: string };
export type Certificate = {
  id: string; name: string; targets: string[]; hosts: string[]; digest: string; expires: number;
  autoRenew: boolean; renewDays: number; renewable: boolean; problem?: string;
};
export type Cluster = {
  id: string; name: string; revision: number; primary: string;
  nodes: ClusterNode[]; users: ClusterUser[]; certificates: Certificate[];
  issueDomains?: string[];
};
export type Receipt = { revision: number; at: number; error?: string; applied?: Record<string, string> };
export type ClusterView = {
  config: Cluster; local: string; pending: boolean;
  receipts: Record<string, Receipt>;
  events: { at: number; actor: string; message: string }[];
};
export type ClusterList = { actor: string; items: ClusterView[]; unreadable: number };
type Option = { name: string; id: string };
export type Catalog = { certificates: Option[]; dns: Option[] };
export type Change =
  | { action: "create"; name: string; user: { name: string }; node: Address }
  | { action: "prepare"; name: string; user: { name: string }; node: Address; leader: ClusterNode }
  | { action: "add"; node: ClusterNode }
  | { action: "remove"; target: string }
  | { action: "user" | "revoke"; user: ClusterUser }
  | { action: "sync" | "disconnect" | "catalog" }
  | { action: "grantDNS"; domains: string[]; dnsAccount: string }
  | { action: "issue"; targets: string[]; name: string; domains: string[]; dnsAccount: string; renewDays: number }
  | { action: "share"; name: string; targets: string[] }
  | { action: "unshare" | "renew" | "rename"; name: string };

export function listClusters(connection: ConnectionPayload) {
  return invoke<ClusterList>("cluster_action", { connection, request: { action: "list" } });
}

export function command<T = boolean>(connection: ConnectionPayload, actor: string, config: Cluster | undefined, change: Change) {
  const request = { ...change, id: config?.id, revision: config?.revision };
  return invoke<T>("cluster_action", { connection, actor, request });
}

export function pairCandidates(tabs: TerminalTab[], current: string) {
  return tabs.flatMap((tab) => {
    const { ssh, helper } = workspaceReadiness(tab);
    if (ssh.status !== "ready" || ssh.sessionId === current || helper.status !== "ready" || ssh.connection.username !== "root") return [];
    return [{ value: tab.id, label: tab.title, connection: ssh.connection }];
  });
}

export function nodeStatus(view: ClusterView, node: ClusterNode) {
  const receipt = view.receipts[node.id];
  if (node.id === view.config.primary && node.id === view.local) return mark("主节点");
  if (receipt?.error) return mark("待重试");
  if (receipt && receipt.revision === view.config.revision) return mark("已同步");
  if (node.id === view.local || view.local === view.config.primary) return mark("待同步");
  return mark("未查询");
}

export function deployed(view: ClusterView, cert: Certificate) {
  const targets = view.local === view.config.primary ? cert.targets : cert.targets.filter((id) => id === view.local);
  const done = targets.filter((id) => {
    const receipt = view.receipts[id];
    return receipt?.revision === view.config.revision && receipt.applied?.[cert.id] === cert.digest;
  }).length;
  return targets.length ? `${done} / ${targets.length}` : view.local === view.config.primary ? tr("仅主节点") : tr("未分配");
}
