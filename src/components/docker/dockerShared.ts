import type {
  DockerComposeProject,
  DockerComposeService,
  DockerContainerCreateRequest,
  DockerContainerDetail,
  DockerContainerInfo,
  DockerImageInfo,
} from "../../types";
import type { DockerAvailability, DockerStatusFilter } from "./types";

export const RESTART_POLICIES = [
  { label: "no", value: "no" },
  { label: "always", value: "always" },
  { label: "unless-stopped", value: "unless-stopped" },
  { label: "on-failure", value: "on-failure" },
];

export const DEFAULT_COMPOSE_YAML = `services:
  app:
    image: nginx:alpine
    ports:
      - "8080:80"
    restart: unless-stopped
`;

function safeArray<T>(value: T[] | null | undefined): T[] {
  return Array.isArray(value) ? value : [];
}

function compactList(values?: string[]) {
  return (values ?? []).map((value) => value.trim()).filter(Boolean);
}

function splitCommand(value?: string) {
  return compactList((value ?? "").split(/\s+/));
}

export function matchesKeyword(haystacks: Array<string | undefined>, keyword: string) {
  const value = keyword.trim().toLowerCase();
  if (!value) {
    return true;
  }
  return haystacks.some((item) => (item ?? "").toLowerCase().includes(value));
}

function isRunningState(state: string) {
  return state === "running";
}

function isStoppedState(state: string) {
  return state === "exited" || state === "dead" || state === "created" || state === "stopped";
}

export function filterContainers(
  containers: DockerContainerInfo[],
  keyword: string,
  status: DockerStatusFilter,
) {
  return containers.filter((container) => {
    if (status === "running" && !isRunningState(container.state)) {
      return false;
    }
    if (status === "stopped" && !isStoppedState(container.state)) {
      return false;
    }
    return matchesKeyword(
      [
        container.name,
        container.image,
        container.status,
        container.composeProject,
        ...safeArray(container.ports).map((port) => `${port.host} ${port.container}`),
        ...safeArray(container.networks).map((network) => `${network.name} ${network.ip}`),
      ],
      keyword,
    );
  });
}

export function filterComposeProjects(projects: DockerComposeProject[], keyword: string, status: DockerStatusFilter) {
  return projects.filter((project) => {
    if (status === "running" && project.status !== "running") {
      return false;
    }
    if (status === "stopped" && project.status !== "stopped") {
      return false;
    }
    return matchesKeyword([project.name, project.configFiles, project.rawStatus, project.status], keyword);
  });
}

export function filterImages(images: DockerImageInfo[], keyword: string) {
  return images.filter((image) => matchesKeyword([image.repoTag, image.id, image.size], keyword));
}

export function containerDisplayStatus(container: DockerContainerInfo) {
  switch (container.state) {
    case "running":
      return { label: "已启动", color: "success" as const };
    case "exited":
    case "dead":
    case "created":
      return { label: "已停止", color: "error" as const };
    case "restarting":
      return { label: "重启中", color: "processing" as const };
    case "paused":
      return { label: "已暂停", color: "warning" as const };
    default:
      return { label: container.status || container.state, color: "default" as const };
  }
}

export function composeDisplayStatus(project: DockerComposeProject) {
  switch (project.status) {
    case "running":
      return { label: "已启动", color: "success" as const };
    case "stopped":
      return { label: "已停止", color: "error" as const };
    case "restarting":
      return { label: "重启中", color: "processing" as const };
    case "paused":
      return { label: "已暂停", color: "warning" as const };
    default:
      return { label: project.rawStatus || "部分运行", color: "default" as const };
  }
}

function serviceIsRunning(status: string) {
  return status.toLowerCase().includes("running");
}

function serviceIsRestarting(status: string) {
  return status.toLowerCase().includes("restart");
}

function serviceIsPaused(status: string) {
  return status.toLowerCase().includes("paused");
}

export function serviceStatusColor(status: string) {
  if (serviceIsRestarting(status)) {
    return "processing";
  }
  if (serviceIsRunning(status)) {
    return "success";
  }
  if (serviceIsPaused(status)) {
    return "warning";
  }
  return "error";
}

export function formatPortItems(ports: DockerContainerInfo["ports"]) {
  return safeArray(ports)
    .map((port) => (port.host ? `${port.container} → ${port.host}` : port.container));
}

export function formatContainerIps(networks: DockerContainerInfo["networks"]) {
  const ips = safeArray(networks)
    .map((network) => network.ip.trim())
    .filter(Boolean);
  return ips.length ? ips.join(", ") : "-";
}

export function formatContainerNetworks(networks: DockerContainerInfo["networks"]) {
  const items = safeArray(networks)
    .map((network) => {
      const ip = network.ip.trim();
      const name = network.name.trim();
      if (ip && name) {
        return `${name}: ${ip}`;
      }
      return ip || name;
    })
    .filter(Boolean);
  return items.length ? items.join("\n") : "-";
}

export function shortId(id: string) {
  return id.length > 12 ? id.slice(0, 12) : id || "-";
}

export function composeFolder(project: DockerComposeProject) {
  const firstConfig = project.configFiles
    .split(",")
    .map((item) => item.trim())
    .find(Boolean);
  if (!firstConfig) {
    return "";
  }
  const index = firstConfig.lastIndexOf("/");
  return index <= 0 ? "/" : firstConfig.slice(0, index);
}

export function composeFilePath(project: DockerComposeProject) {
  return (
    project.configFiles
      .split(",")
      .map((item) => item.trim())
      .find(Boolean) ?? ""
  );
}

export function filterLogs(logs: string, keyword: string) {
  const value = keyword.trim().toLowerCase();
  if (!value) {
    return logs || "暂无日志";
  }
  return (
    logs
      .split("\n")
      .filter((line) => line.toLowerCase().includes(value))
      .join("\n") || "无匹配日志"
  );
}

export function trimLogBuffer(value: string) {
  const limit = 400_000;
  if (value.length <= limit) {
    return value;
  }
  return value.slice(value.length - limit);
}

export function logStatusText(status?: string) {
  switch (status) {
    case "connecting":
      return "连接中";
    case "streaming":
      return "实时跟随";
    case "stopped":
      return "已停止";
    case "closed":
      return "已结束";
    case "error":
      return "错误";
    default:
      return "日志";
  }
}

export function logStatusColor(status?: string) {
  switch (status) {
    case "streaming":
      return "success";
    case "connecting":
      return "processing";
    case "error":
      return "error";
    default:
      return "default";
  }
}

export function normalizeContainer(container: DockerContainerInfo): DockerContainerInfo {
  return {
    ...container,
    ports: safeArray(container.ports),
    networks: safeArray(container.networks),
  };
}

export type DockerComposeServiceResponse = Omit<DockerComposeService, "ports"> & {
  ports?: string[] | null;
};

export type DockerComposeProjectResponse = Omit<DockerComposeProject, "services"> & {
  services?: DockerComposeServiceResponse[] | null;
};

export function normalizeComposeServices(services?: DockerComposeServiceResponse[] | null): DockerComposeService[] {
  return safeArray(services).map((service) => ({ ...service, ports: safeArray(service.ports) }));
}

export function normalizeComposeProject(project: DockerComposeProjectResponse): DockerComposeProject {
  return {
    ...project,
    services: normalizeComposeServices(project.services),
  };
}

export function normalizeContainerDetail(detail: DockerContainerDetail): DockerContainerDetail {
  return {
    ...detail,
    env: safeArray(detail.env),
    networks: safeArray(detail.networks),
    mounts: safeArray(detail.mounts),
    ports: safeArray(detail.ports),
  };
}

export function formatDockerError(error: unknown) {
  return String(error);
}

export function isImageBusyError(message: string) {
  const value = message.toLowerCase();
  return (
    value.includes("conflict") ||
    value.includes("being used") ||
    value.includes("must be forced") ||
    value.includes("referenced in multiple")
  );
}

export function parseDockerAvailability(message: string): DockerAvailability {
  const normalized = message.toLowerCase();
  if (
    message.startsWith("DOCKER_NOT_INSTALLED:") ||
    normalized.includes("docker: command not found") ||
    normalized.includes("docker command not found") ||
    (normalized.includes("executable file not found") && normalized.includes("docker"))
  ) {
    return { status: "unavailable", reason: "not-installed", message };
  }
  if (message.startsWith("DOCKER_DAEMON_UNAVAILABLE:") || normalized.includes("cannot connect")) {
    return { status: "unavailable", reason: "daemon", message };
  }
  if (message.startsWith("DOCKER_PERMISSION_DENIED:") || normalized.includes("permission denied")) {
    return { status: "unavailable", reason: "permission", message };
  }
  return { status: "unavailable", reason: "other", message };
}

export function dockerUnavailableTitle(reason?: DockerAvailability["reason"]) {
  switch (reason) {
    case "daemon":
      return "Docker daemon 未运行";
    case "permission":
      return "没有 Docker 权限";
    case "not-installed":
      return "Docker 未安装";
    default:
      return "无法使用 Docker";
  }
}

export function dockerUnavailableHint(reason?: DockerAvailability["reason"]) {
  switch (reason) {
    case "daemon":
      return "远程主机已检测到 docker 命令，但无法连接到 daemon。启动 Docker 服务后再刷新。";
    case "permission":
      return "当前用户没有访问 Docker 的权限。把用户加入 docker 组后重新登录即可。";
    case "not-installed":
      return "当前远程主机未检测到 Docker 命令，安装 Docker 后可在此管理容器、镜像和 Compose 项目。";
    default:
      return "当前无法访问远程 Docker，确认安装、服务状态和权限后重试。";
  }
}

export function buildDockerRunCommand(detail: DockerContainerDetail) {
  const args = ["docker run -d"];
  if (detail.name) {
    args.push(`--name ${shellSingleQuote(detail.name)}`);
  }
  if (detail.hostname) {
    args.push(`--hostname ${shellSingleQuote(detail.hostname)}`);
  }
  if (detail.restartPolicy && detail.restartPolicy !== "no") {
    args.push(`--restart ${detail.restartPolicy}`);
  }
  if (detail.networkMode && detail.networkMode !== "default") {
    args.push(`--network ${shellSingleQuote(detail.networkMode)}`);
  }
  if (detail.workingDir) {
    args.push(`-w ${shellSingleQuote(detail.workingDir)}`);
  }
  if (detail.entrypoint?.length) {
    args.push(`--entrypoint ${shellSingleQuote(detail.entrypoint[0])}`);
  }
  for (const port of safeArray(detail.ports)) {
    if (port.host && port.container) {
      const host = port.host.replace(/^0\.0\.0\.0:/, "");
      args.push(`-p ${host}:${stripProtocol(port.container)}`);
    }
  }
  for (const env of safeArray(detail.env)) {
    args.push(`-e ${shellSingleQuote(env)}`);
  }
  for (const mount of safeArray(detail.mounts)) {
    if (mount.source && mount.destination) {
      const suffix = mount.mode && mount.mode !== "rw" && mount.mode !== "true" ? `:${mount.mode}` : "";
      args.push(`-v ${shellSingleQuote(`${mount.source}:${mount.destination}${suffix}`)}`);
    }
  }
  args.push(detail.image);
  for (const part of safeArray(detail.cmd)) {
    args.push(shellSingleQuote(part));
  }
  return args.join(" \\\n  ");
}

export function toCreateRequest(values: {
  image: string;
  name?: string;
  hostname?: string;
  restartPolicy?: DockerContainerCreateRequest["restartPolicy"];
  command?: string;
  entrypoint?: string;
  workingDir?: string;
  network?: string;
  cpus?: string;
  memory?: string;
  ports?: Array<{ host?: string; container?: string; protocol?: string }>;
  env?: Array<{ key?: string; value?: string }>;
  volumes?: Array<{ source?: string; destination?: string; readOnly?: boolean }>;
}): DockerContainerCreateRequest {
  return {
    image: values.image.trim(),
    name: values.name?.trim() || undefined,
    hostname: values.hostname?.trim() || undefined,
    restartPolicy: values.restartPolicy || "no",
    command: splitCommand(values.command),
    entrypoint: values.entrypoint?.trim() || undefined,
    workingDir: values.workingDir?.trim() || undefined,
    network: values.network?.trim() || undefined,
    cpus: values.cpus?.trim() || undefined,
    memory: values.memory?.trim() || undefined,
    ports: compactList(
      (values.ports ?? []).map((port) => {
        const container = port.container?.trim();
        if (!container) {
          return "";
        }
        const protocol = port.protocol && port.protocol !== "tcp" ? `/${port.protocol}` : "";
        const host = port.host?.trim();
        return host ? `${host}:${container}${protocol}` : `${container}${protocol}`;
      }),
    ),
    env: compactList(
      (values.env ?? []).map((item) => {
        const key = item.key?.trim();
        if (!key) {
          return "";
        }
        return `${key}=${item.value ?? ""}`;
      }),
    ),
    volumes: compactList(
      (values.volumes ?? []).map((item) => {
        const source = item.source?.trim();
        const destination = item.destination?.trim();
        if (!source || !destination) {
          return "";
        }
        return item.readOnly ? `${source}:${destination}:ro` : `${source}:${destination}`;
      }),
    ),
  };
}

function stripProtocol(value: string) {
  return value.replace(/\/(tcp|udp)$/i, "");
}

function shellSingleQuote(value: string) {
  if (/^[A-Za-z0-9_./:=-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
