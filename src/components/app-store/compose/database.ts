import { tr } from "../../../i18n";
import { invoke } from "@tauri-apps/api/core";
import { Database, DatabaseZap, Layers3 } from "lucide-react";
import type { PortForwardRule } from "../../../types";
import type { ComposeTemplate } from "../store";
import { containerAddress, proxyTarget, type Binding } from "./binding";

export type Engine = NonNullable<ComposeTemplate["database"]>;
export const databaseIcons = { redis: Layers3, mysql: Database, postgres: DatabaseZap };
export const admins = { redis: "default", mysql: "root", postgres: "postgres" };
export type DatabaseOperation =
  | { kind: "overview" | "password" | "rotate" }
  | { kind: "create" | "drop" | "grant" | "revoke" | "backup"; name: string }
  | { kind: "restore"; file: string; name: string }
  | { kind: "removeBackup"; file: string }
  | { kind: "schedule"; hour: number; keep: number }
  | { kind: "configure"; text: string; expected: string };
export type Backup = { file: string; size: number; modified: number; automatic: boolean; name: string };
export type DatabaseRow = { name: string; login?: string; enabled: boolean };
export type DatabaseResult = {
  password?: string;
  username?: string;
  resources?: string;
  connections?: string;
  config?: string;
  databases?: DatabaseRow[];
  backups?: Backup[];
  schedule?: { hour: number; keep: number };
  warning?: string;
};

export function validDatabaseName(name: string) {
  return /^[a-z][a-z0-9_]{0,21}$/.test(name) && !name.startsWith("pg_") &&
    !["mysql", "information_schema", "performance_schema", "sys", "postgres", "template0", "template1"].includes(name);
}
export function databaseAddress(binding: Binding, port: number) {
  return proxyTarget(binding) ?? containerAddress(port);
}
export function connectionUri(engine: Engine, address: string, password: string, name = "", username = admins[engine]) {
  const scheme = engine === "postgres" ? "postgresql" : engine;
  const path = engine === "redis" ? "0" : name || (engine === "postgres" ? "postgres" : "");
  return `${scheme}://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${address}/${encodeURIComponent(path)}`;
}

// Reuse only local loopback rules. An existing listener on 0.0.0.0 must
// never be silently enabled when the user asks for local access.
export function databaseForward(rules: PortForwardRule[], target: string) {
  const matches = rules.filter(r => r.forwardType === "local" && r.targetAddr === target &&
    /^127\.0\.0\.1:\d+$/.test(r.listenAddr));
  return matches.find(r => r.enabled) ?? matches.find(r => r.listenAddr === "127.0.0.1:0");
}
export async function loadForward(sessionId: string, target: string) {
  return databaseForward(await invoke<PortForwardRule[]>("list_ssh_port_forwards", { sessionId }), target);
}
export async function toggleForward(sessionId: string, target: string, closeId?: string) {
  const rule = await loadForward(sessionId, target);
  if (closeId && rule?.id !== closeId) throw new Error(tr("转发规则已变化，请刷新后重试。"));
  if (rule) {
    const enabled = !closeId;
    if (rule.enabled !== enabled) await invoke("set_ssh_port_forward_enabled", { sessionId, id: rule.id, enabled });
  } else {
    await invoke("create_ssh_port_forward", {
      sessionId, request: { forwardType: "local", listenAddr: "127.0.0.1:0", targetAddr: target },
    });
  }
}

type Setting = { label: string; unit: string; min: number; max: number; line: (n: number) => string };
export function databaseFields(engine: Engine): Setting[] {
  if (engine === "redis") return [
    { label: tr("内存上限（0 为不限）"), unit: "MB", min: 0, max: 1048576, line: n => `maxmemory ${n}mb` },
    { label: tr("RDB 快照间隔（数据有变化时）"), unit: tr("秒"), min: 1, max: 86400, line: n => `save ${n} 1` },
  ];
  return [
    { label: tr("最大连接数"), unit: tr("个"), min: 10, max: 10000,
      line: n => engine === "mysql" ? `max_connections=${n}` : `max_connections = ${n}` },
    { label: engine === "mysql" ? tr("InnoDB 缓冲池") : tr("共享缓冲区"), unit: "MB", min: 8, max: 1048576,
      line: n => engine === "mysql" ? `innodb_buffer_pool_size=${n}M` : `shared_buffers = ${n}MB` },
  ];
}

export function parseSettings(engine: Engine, input: string) {
  const lines = input.trim().split(/\r?\n/);
  const values = lines.map(l => Number(l.match(/\d+/)?.[0]));
  if (lines.length !== 2 || !databaseFields(engine).every((f, i) =>
    values[i] >= f.min && values[i] <= f.max && lines[i] === f.line(values[i]))) return;
  return values;
}
