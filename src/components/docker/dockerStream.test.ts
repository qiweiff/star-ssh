import { beforeEach, expect, it, vi } from "vitest";
import type { DockerStreamEvent } from "./types";

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn(), unlisten: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: ipc.listen }));
import { openDockerStream } from "./dockerStream";

let emit: (payload: DockerStreamEvent) => void;
let acknowledge: (id: string) => void;
beforeEach(() => {
  vi.resetAllMocks();
  ipc.listen.mockImplementation(async (_name, listener) => {
    emit = (payload) => listener({ payload });
    return ipc.unlisten;
  });
  ipc.invoke.mockImplementation((cmd: string) =>
    cmd.endsWith("_start")
      ? new Promise<string>((resolve) => {
          acknowledge = resolve;
        })
      : Promise.resolve(),
  );
});

it("replays only this stream's early output and completion after the start reply", async () => {
  const seen: string[] = [];
  const stream = openDockerStream(
    "logs",
    {},
    {
      ready: (id) => seen.push(id),
      event: (e) => seen.push(e.kind + e.data),
      error: vi.fn(),
    },
  );
  await Promise.resolve();
  emit({ streamId: "other", kind: "error", data: "different tab" });
  emit({ streamId: "one", kind: "data", data: "first" });
  emit({ streamId: "one", kind: "error", data: "failed" });
  emit({ streamId: "one", kind: "closed", data: "" });
  acknowledge("one");
  await Promise.resolve();
  expect(seen).toEqual(["one", "datafirst", "errorfailed", "closed"]);
  expect(ipc.unlisten).toHaveBeenCalledTimes(1);
  stream.stop();
  expect(ipc.invoke).toHaveBeenCalledTimes(1);
});

it("stops a native stream that finishes starting after the panel has closed", async () => {
  const handlers = { ready: vi.fn(), event: vi.fn(), error: vi.fn() };
  const stream = openDockerStream("pull", { reference: "fixture" }, handlers);
  await Promise.resolve();
  stream.stop();
  stream.stop();
  acknowledge("late");
  await Promise.resolve();
  expect(handlers.ready).not.toHaveBeenCalled();
  expect(ipc.unlisten).toHaveBeenCalledTimes(1);
  expect(ipc.invoke).toHaveBeenCalledWith("docker_image_pull_stop", { streamId: "late" });
});
