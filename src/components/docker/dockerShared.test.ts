import { describe, expect, it } from "vitest";
import { selectLanguage, tr } from "../../i18n";
import {
  filterContainers,
  filterLogs,
  formatDockerError,
  isImageBusyError,
  matchesKeyword,
  normalizeComposeProject,
  normalizeComposeServices,
  parseDockerAvailability,
  toCreateRequest,
} from "./dockerShared";
import type { DockerContainerInfo } from "../../types";
import { isDockerOverlayView } from "./types";

const nginx: DockerContainerInfo = {
  id: "abc",
  name: "nginx-prod",
  image: "nginx:alpine",
  state: "running",
  status: "Up 3 days",
  ports: [{ host: "0.0.0.0:8080", container: "80/tcp" }],
  networks: [{ name: "bridge", ip: "172.17.0.2", gateway: "172.17.0.1" }],
  cpuPercent: 0.2,
  memUsage: "12MB",
  memLimit: "2GB",
  createdAt: "2026-05-28T10:00:00Z",
};

describe("dockerShared", () => {
  it("normalizes omitted, null, and empty Compose ports consistently in both responses", () => {
    const web = { name: "web", image: "nginx", status: "running" };
    const services = [web, { ...web, ports: null }, { ...web, ports: [] }, { ...web, ports: ["8080:80"] }];
    const project = { name: "demo", status: "running" as const, configFiles: "compose.yaml", services };
    const normalized = normalizeComposeServices(services);
    expect(normalized).toEqual([
      { ...web, ports: [] }, { ...web, ports: [] }, { ...web, ports: [] }, { ...web, ports: ["8080:80"] },
    ]);
    expect(normalizeComposeProject(project).services).toEqual(normalized);
    expect(normalizeComposeServices(null)).toEqual([]);
  });

  it("matches keywords across fields", () => {
    expect(matchesKeyword(["nginx-prod", "80/tcp"], "8080")).toBe(false);
    expect(matchesKeyword(["nginx-prod", "0.0.0.0:8080"], "8080")).toBe(true);
  });

  it("filters containers by keyword and status", () => {
    const stopped = { ...nginx, name: "old-redis", image: "redis:7", state: "exited" as const };
    expect(filterContainers([nginx, stopped], "nginx", "all")).toEqual([nginx]);
    expect(filterContainers([nginx, stopped], "", "stopped")).toEqual([stopped]);
    expect(filterContainers([nginx, stopped], "8080", "running")).toEqual([nginx]);
  });

  it("filters logs by keyword", () => {
    expect(filterLogs("hello\nworld\nHello docker", "hello")).toBe("hello\nHello docker");
    expect(filterLogs("", "x")).toBe("无匹配日志");
  });

  it("detects image busy errors that need a force delete", () => {
    expect(
      isImageBusyError(
        "conflict: unable to delete sha256:abc (must be forced) - image is being used by running container 123",
      ),
    ).toBe(true);
    expect(isImageBusyError("image is referenced in multiple repositories")).toBe(true);
    expect(isImageBusyError("no such image")).toBe(false);
  });

  it("detects docker availability errors", () => {
    expect(parseDockerAvailability("DOCKER_NOT_INSTALLED: missing").reason).toBe("not-installed");
    expect(parseDockerAvailability("DOCKER_DAEMON_UNAVAILABLE: cannot connect").reason).toBe("daemon");
    expect(parseDockerAvailability("DOCKER_PERMISSION_DENIED: denied").reason).toBe("permission");
    expect(parseDockerAvailability("container not found").reason).toBe("other");
  });

  it("localizes known Docker errors without rewriting remote messages or logs", () => {
    const known = new Error("请联系管理员启动 Docker 服务。");
    const output = "remote daemon: 请联系管理员启动 Docker 服务。";
    try {
      for (const locale of ["en", "ru", "ja"] as const) {
        selectLanguage(locale);
        expect(formatDockerError(known)).toBe(tr(known.message));
        expect(formatDockerError(known)).not.toBe(known.message);
        expect(formatDockerError(output)).toBe(output);
        expect(filterLogs(known.message, "")).toBe(known.message);
      }
    } finally {
      selectLanguage("system");
    }
  });

  it("converts create form values into helper payload", () => {
    expect(
      toCreateRequest({
        image: " nginx:alpine ",
        name: " web ",
        command: "nginx -g daemon off;",
        entrypoint: "/docker-entrypoint.sh",
        ports: [{ host: "8080", container: "80", protocol: "tcp" }],
        env: [{ key: "FOO", value: "bar" }, { key: "", value: "skip" }],
        volumes: [{ source: "/data", destination: "/var/www", readOnly: true }],
        network: "bridge",
        cpus: "0.5",
        memory: "256m",
        restartPolicy: "unless-stopped",
      }),
    ).toEqual({
      image: "nginx:alpine",
      name: "web",
      hostname: undefined,
      restartPolicy: "unless-stopped",
      command: ["nginx", "-g", "daemon", "off;"],
      entrypoint: "/docker-entrypoint.sh",
      workingDir: undefined,
      network: "bridge",
      cpus: "0.5",
      memory: "256m",
      ports: ["8080:80"],
      env: ["FOO=bar"],
      volumes: ["/data:/var/www:ro"],
    });
  });
});

describe("docker overlay views", () => {
  it("treats logs and container pages as overlays", () => {
    expect(isDockerOverlayView({ kind: "list" })).toBe(false);
    expect(isDockerOverlayView({ kind: "compose-create" })).toBe(false);
    expect(isDockerOverlayView({ kind: "container-create" })).toBe(true);
    expect(isDockerOverlayView({ kind: "container-detail", name: "nginx" })).toBe(true);
    expect(
      isDockerOverlayView({
        kind: "logs",
        streamKind: "container",
        target: "nginx",
      }),
    ).toBe(true);
  });
});
