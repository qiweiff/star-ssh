import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { DockerStreamEvent } from "./types";

const commands = {
  logs: { event: "docker-log-stream", start: "docker_log_stream_start", stop: "docker_log_stream_stop" },
  pull: { event: "docker-pull-stream", start: "docker_image_pull_start", stop: "docker_image_pull_stop" },
};

export function openDockerStream(
  kind: keyof typeof commands,
  request: object,
  handlers: {
    ready: (id: string) => void;
    event: (event: DockerStreamEvent) => void;
    error: (error: unknown) => void;
  },
) {
  const command = commands[kind];
  let id: string | undefined;
  let stopped = false;
  let unlisten: (() => void) | undefined;

  function release() {
    unlisten?.();
    unlisten = undefined;
  }
  function deliver(event: DockerStreamEvent) {
    if (stopped || event.streamId !== id) return;
    handlers.event(event);
    if (event.kind === "closed") {
      stopped = true;
      release();
    }
  }
  async function stopNative() {
    if (id) await invoke(command.stop, { streamId: id }).catch(() => undefined);
  }
  async function start() {
    // Rust starts sending output before the start IPC reply reaches the WebView.
    const early: DockerStreamEvent[] = [];
    try {
      unlisten = await listen<DockerStreamEvent>(command.event, ({ payload }) => {
        if (stopped) return;
        if (id === undefined) early.push(payload);
        else deliver(payload);
      });
      if (stopped) {
        release();
        return;
      }
      id = await invoke<string>(command.start, { request });
      if (stopped) {
        await stopNative();
        return;
      }
      handlers.ready(id);
      for (const event of early) deliver(event);
      early.length = 0;
    } catch (error) {
      release();
      if (!stopped) handlers.error(error);
      stopped = true;
    }
  }
  void start();
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      release();
      void stopNative();
    },
  };
}
