import { invoke } from "@tauri-apps/api/core";
import type { ConnectionPayload } from "../../types";

export type DockerEngine = {
  state: "missing" | "running" | "stopped" | "permission" | "unreachable";
  version: string;
  compose: string;
  platform: string;
  arch: string;
  action?: "install" | "start" | "compose";
  blocked?: string;
};

export type EngineAction =
  | { action: "install"; version: string; dataRoot: string; mirrors: string[]; boot: boolean }
  | { action: "start" | "compose" };

export function readDockerEngine(connection: ConnectionPayload) {
  return invoke<DockerEngine>("docker_engine_status", { connection });
}

// Compose-based store apps can share this read-only dependency check.
// Resolving a requirement never installs a package or starts a service.
export function dockerRequirement(engine: DockerEngine, needs: "engine" | "compose") {
  if (engine.state === "running" && (needs === "engine" || engine.compose)) return "ready";
  if (engine.blocked) return "blocked";
  if (engine.state === "missing" && engine.action === "install") return "install";
  if (engine.state === "stopped" && engine.action === "start") return "start";
  if (engine.state === "running" && engine.action === "compose") return "compose";
  return "blocked";
}

const labels = {
  missing: "未安装", running: "运行中", stopped: "已停止", permission: "权限不足", unreachable: "无法连接",
};

export function dockerCard(engine: DockerEngine) {
  const requirement = dockerRequirement(engine, "compose");
  const running = engine.state === "running";
  return {
    running, installed: engine.state !== "missing",
    label: labels[engine.state],
    version: running
      ? `v${engine.version} · ${engine.compose ? "Compose v" + engine.compose : "缺少 Compose"}`
      : engine.state === "missing" ? "Docker 官方 APT 源" : "Docker Engine",
    button: requirement === "blocked" && !running ? "查看详情" : undefined,
  };
}

export function dockerSettings(dataRoot: string, mirrors: string) {
  const path = dataRoot.trim();
  if (path && (!path.startsWith("/") || /\/(?:\.{1,2})?(?:\/|$)/.test(path) || /[\r\n\0]/.test(path))) {
    throw new Error("请填写完整的绝对路径，如 /data/docker");
  }
  const addresses = [...new Set(mirrors.split("\n").map(v => v.trim()).filter(Boolean))];
  if (addresses.length > 8) throw new Error("最多可配置 8 个镜像加速地址");
  const validated = addresses.map(address => {
    try {
      const u = new URL(address);
      if (u.protocol === "https:" && !u.username && !u.password && u.pathname === "/" &&
          !/[?#@\\]/.test(address) && /^https:\/\/[^/\s]+\/?$/i.test(address)) return u.origin;
    } catch { /* Show the same hint for malformed URLs. */ }
    throw new Error("镜像加速地址应为 HTTPS 站点，不含账号、路径或参数");
  });
  return { dataRoot: path, mirrors: [...new Set(validated)] };
}
