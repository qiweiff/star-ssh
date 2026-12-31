import { expect, it, vi } from "vitest";
import type { ConnectionPayload, FileTransferTaskDraft } from "../types";

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), save: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: ipc.save }));
import { fileTransferActions } from "./fileTransferActions";

it("keeps the chosen download path for a failed task and its retry", async () => {
  const created: FileTransferTaskDraft[] = [];
  const message = { error: vi.fn(), success: vi.fn(), info: vi.fn() };
  const connection = { host: "test.local" } as ConnectionPayload;
  const actions = fileTransferActions({
    connection,
    message,
    updateTask: vi.fn(),
    createTasks: (tasks) => tasks.map((task) => String(created.push(task))),
  });
  ipc.save.mockResolvedValue("C:/downloads/renamed.log");
  ipc.invoke.mockRejectedValueOnce(new Error("disconnected")).mockResolvedValueOnce(undefined);
  await actions.chooseDownload([
    { kind: "file", name: "app.log", path: "/var/log/app.log", size: 100, permissions: "644" },
  ]);
  expect(message.error).toHaveBeenCalledWith("下载失败");
  created[0].retry!();
  await vi.waitFor(() => expect(message.success).toHaveBeenCalledWith("下载完成"));
  expect(created.map((task) => task.kind)).toEqual(["file", "file"]);
  expect(ipc.save).toHaveBeenCalledTimes(1);
  expect(ipc.invoke).toHaveBeenLastCalledWith("file_download", {
    request: {
      connection,
      taskId: "2",
      localPath: "C:/downloads/renamed.log",
      remotePath: "/var/log/app.log",
    },
  });
});

it("keeps the remote entry kind when creating a directory download task", async () => {
  const created: FileTransferTaskDraft[] = [];
  const actions = fileTransferActions({
    connection: { host: "test.local" } as ConnectionPayload,
    message: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
    updateTask: vi.fn(),
    createTasks: (tasks) => tasks.map((task) => String(created.push(task))),
  });
  await actions.downloadToDirectory([
    { kind: "directory", name: "conf.d", path: "/etc/nginx/conf.d", size: 0, permissions: "755" },
  ], "C:/downloads");
  expect(created).toMatchObject([{ kind: "directory", name: "conf.d" }]);
});
