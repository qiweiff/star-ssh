import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

type ApprovalNotification = {
  taskId: string;
  title: string;
  body: string;
};

/** Only pass localized, generic copy. Keep request details inside StarSSH. */
export function notifyMcpApproval({ taskId, title, body }: ApprovalNotification): Promise<void> {
  return invoke<void>("notify_mcp_approval", { taskId, title, body });
}

/** A notification click only opens the review UI for a still-pending task. */
export function listenMcpApprovalClick(onOpen: (taskId: string) => void): Promise<UnlistenFn> {
  return listen<string>("mcp-approval-open", ({ payload }) => {
    if (typeof payload === "string" && payload) onOpen(payload);
  }, { target: "main" });
}
