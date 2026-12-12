import type { DockerComposeProject } from "../../types";

export type DockerSection =
  | "overview"
  | "containers"
  | "compose"
  | "images"
  | "networks"
  | "volumes";

export type DockerStatusFilter = "all" | "running" | "stopped";

export type DockerLogsKind = "container" | "compose";

export type DockerView =
  | { kind: "list" }
  | { kind: "container-detail"; name: string; fromCompose?: DockerComposeProject }
  | { kind: "container-create" }
  | { kind: "compose-detail"; project: DockerComposeProject }
  | { kind: "compose-create" }
  | { kind: "network-detail"; name: string }
  | { kind: "network-create" }
  | { kind: "volume-detail"; name: string }
  | { kind: "volume-create" }
  | { kind: "logs"; title: string; streamKind: DockerLogsKind; target: string; tail?: number; project?: string }
  | { kind: "pull"; reference: string };

export function isDockerOverlayView(view: DockerView) {
  return (
    view.kind === "logs" ||
    view.kind === "container-detail" ||
    view.kind === "container-create"
  );
}

export type DockerAvailability = {
  status: "unknown" | "available" | "unavailable";
  reason?: "not-installed" | "daemon" | "permission" | "other";
  message?: string;
};

export type DockerLogsState = {
  title: string;
  logs: string;
  loading: boolean;
  keyword: string;
  streamId?: string;
  streamKind: DockerLogsKind;
  target: string;
  project?: string;
  tail: number;
  following: boolean;
  status: "connecting" | "streaming" | "stopped" | "closed" | "error";
};

export type DockerPullState = {
  reference: string;
  streamId?: string;
  output: string;
  status: "connecting" | "pulling" | "stopped" | "closed" | "error";
};

export type DockerStreamEvent = {
  streamId: string;
  kind: "data" | "error" | "closed";
  data: string;
};
