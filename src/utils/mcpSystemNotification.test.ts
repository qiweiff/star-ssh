import { beforeEach, expect, it, vi } from "vitest";
import { listenMcpApprovalClick, notifyMcpApproval } from "./mcpSystemNotification";

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: ipc.listen }));

const taskId = "347af794-f26a-496d-ad93-63821ce46075";
beforeEach(() => vi.resetAllMocks());

it("sends only the task identifier and generic copy to the system notification command", async () => {
  const copy = { taskId, title: "Review requested", body: "Open StarSSH to review" };
  const request = { ...copy, target: "private.example", args: { secret: "sensitive" } };
  await notifyMcpApproval(request);
  expect(ipc.invoke).toHaveBeenCalledWith("notify_mcp_approval", copy);
});

it("clicks request review in the main window without making any approval decision", async () => {
  const open = vi.fn();
  const unlisten = vi.fn();
  ipc.listen.mockResolvedValue(unlisten);
  const stop = await listenMcpApprovalClick(open);
  expect(ipc.listen).toHaveBeenCalledWith("mcp-approval-open", expect.any(Function), { target: "main" });
  const listener = ipc.listen.mock.calls[0][1];
  listener({ payload: { taskId, approve: true } });
  listener({ payload: "" });
  listener({ payload: taskId });
  expect(open).toHaveBeenCalledExactlyOnceWith(taskId);
  expect(ipc.invoke).not.toHaveBeenCalled();
  stop();
  expect(unlisten).toHaveBeenCalledOnce();
});
