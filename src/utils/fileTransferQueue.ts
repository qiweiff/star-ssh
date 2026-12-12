import { invoke } from "@tauri-apps/api/core";
import type {
  FileTransferTask,
  FileTransferTaskDraft,
  LocalUploadWalkEntry,
} from "../types";
import { joinRemotePath } from "./remoteFiles";

// Only queued or running jobs can be cancelled. Job status stays on the task
// after completion, so a long-running desktop session need not retain old IDs.
const pendingTransfers = new Map<string, { cancelled: boolean }>();

export function markTransferCancelled(id: string) {
  const pending = pendingTransfers.get(id);
  if (pending) pending.cancelled = true;
}

export function isTransferCancelError(error: unknown) {
  return String(error).toLowerCase().includes("transfer cancelled");
}

export async function planLocalUploads(paths: string[]): Promise<LocalUploadWalkEntry[]> {
  if (paths.length === 0) {
    return [];
  }
  return invoke<LocalUploadWalkEntry[]>("local_file_walk", {
    request: { paths },
  });
}

export type QueuedTransferJob = {
  direction: "upload" | "download";
  name: string;
  sourcePath: string;
  targetPath: string;
  totalBytes?: number;
  retry?: () => void;
};

export async function runQueuedFileTransfers(options: {
  jobs: QueuedTransferJob[];
  createTasks: (tasks: FileTransferTaskDraft[]) => string[];
  updateTask: (id: string, patch: Partial<FileTransferTask>) => void;
  runJob: (job: QueuedTransferJob, taskId: string) => Promise<void>;
}): Promise<{ completed: number; failed: boolean; cancelled: boolean }> {
  const { jobs, createTasks, updateTask, runJob } = options;
  if (jobs.length === 0) {
    return { completed: 0, failed: false, cancelled: false };
  }

  const taskIds = createTasks(
    jobs.map((job) => ({
      direction: job.direction,
      name: job.name,
      sourcePath: job.sourcePath,
      targetPath: job.targetPath,
      totalBytes: job.totalBytes ?? 0,
      status: "queued",
      retry: job.retry,
    })),
  );

  const pending = taskIds.map((id) => {
    const token = { cancelled: false };
    pendingTransfers.set(id, token);
    return token;
  });
  let completed = 0;
  let failed = false;
  let stopped = false;
  let skipped = false;
  try {
    for (const [index, job] of jobs.entries()) {
      const id = taskIds[index];
      const token = pending[index];
      if (failed || stopped || token.cancelled) {
        skipped ||= token.cancelled;
        updateTask(id, { status: "cancelled" });
        continue;
      }
      updateTask(id, { status: "running" });
      try {
        await runJob(job, id);
        if (token.cancelled) {
          stopped = true;
          updateTask(id, { status: "cancelled" });
        } else {
          completed++;
          updateTask(id, { status: "completed" });
        }
      } catch (error) {
        stopped = token.cancelled || isTransferCancelError(error);
        failed = !stopped;
        updateTask(id, { status: stopped ? "cancelled" : "failed", error: stopped ? undefined : String(error) });
      }
    }
    return { completed, failed, cancelled: stopped || skipped };
  } finally {
    for (const id of taskIds) pendingTransfers.delete(id);
  }
}

export function localUploadJobs(
  entries: LocalUploadWalkEntry[],
  targetDir: string,
  retry: (entry: LocalUploadWalkEntry, remotePath: string) => void,
): QueuedTransferJob[] {
  return entries.map((entry) => {
    const targetPath = joinRemotePath(targetDir, entry.relativePath);
    return {
      direction: "upload",
      name: entry.name,
      sourcePath: entry.path,
      targetPath,
      totalBytes: entry.size,
      retry: () => retry(entry, targetPath),
    };
  });
}
