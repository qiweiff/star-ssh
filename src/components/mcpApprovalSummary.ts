import { localizeMessage, tr } from "../i18n";
import type { Task } from "./McpManagement";

export function pendingTasks(tasks: Task[], now = Date.now()) {
  return tasks.filter(task => task.state === "waiting" && (!task.expiresAt || task.expiresAt * 1000 > now));
}

export function approvalSummary(task: Task) {
  const args = task.args as Record<string, unknown> | undefined;
  const preview = task.preview as Record<string, unknown> | undefined;
  let label = localizeMessage(task.label);
  let summary = "";
  let incomplete = false;
  if (task.action.startsWith("forward.")) {
    const create = task.action === "forward.create";
    const rule = create ? args : preview?.current as Record<string, unknown> | undefined;
    if (rule && (create || (typeof args?.id === "string" && rule.id === args.id)) &&
        (rule.forwardType === "local" || rule.forwardType === "remote") &&
        typeof rule.listenAddr === "string" && rule.listenAddr &&
        typeof rule.targetAddr === "string" && rule.targetAddr) {
      const local = rule.forwardType === "local";
      if (create) label = local ? tr("创建本地端口转发") : tr("创建远程端口转发");
      const mode = create ? "" : (local ? tr("本地监听（-L）") : tr("服务器监听（-R）")) + "\n";
      summary = mode + rule.listenAddr + " → " + rule.targetAddr;
    } else {
      incomplete = true;
    }
  } else if (task.action === "terminal.run" && typeof args?.command === "string") {
    summary = args.command;
  } else if (args && Object.keys(args).length) {
    summary = JSON.stringify(args, null, 2);
  }
  // Larger or ambiguous payloads need the full parameter and impact preview.
  const review = incomplete || task.needsInput !== false || !!task.resourceKind || !!task.fields ||
    task.confirmation != null || task.action === "cluster.add" || summary.length > 180 ||
    summary.split("\n").length > 6 || /[\u202a-\u202e\u2066-\u2069]/.test(summary);
  return {
    label, review, summary: summary.length > 180 ? summary.slice(0, 180) + "…" : summary,
    warning: typeof preview?.warning === "string" ? localizeMessage(preview.warning) : "",
  };
}
