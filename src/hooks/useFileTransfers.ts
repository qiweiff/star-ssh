import { tr } from "../i18n";
import { useState, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTauriEvent } from "./useTauriEvent";
import type {
  FileTransferTask,
  FileTransferTaskDraft,
  FileTransferProgress,
  OsClipboardDownloadEvent,
} from "../types";
import { markTransferCancelled } from "../utils/fileTransferQueue";

export function useFileTransfers(activeTabIdRef: RefObject<string>) {
  const [transferTasksByTabId, setTransferTasksByTabId] = useState<Record<string, FileTransferTask[]>>({});
  useTauriEvent<FileTransferProgress>("file-transfer-progress", (progress) => {
    updateTransferTask(progress.taskId, {
      transferredBytes: progress.transferredBytes,
      totalBytes: progress.totalBytes,
      phase: progress.phase,
    });
  });

  useTauriEvent<OsClipboardDownloadEvent>("os-clipboard-download", (payload) => {
    if (payload.status === "started") {
      const tabId = activeTabIdRef.current;
      if (!tabId) {
        return;
      }
      setTransferTasksByTabId((items) => {
        const current = items[tabId] ?? [];
        if (current.some((task) => task.id === payload.taskId)) {
          return items;
        }
        return {
          ...items,
          [tabId]: [
            ...current,
            {
              id: payload.taskId,
              direction: "download",
              name: payload.name,
              kind: "file",
              sourcePath: payload.sourcePath,
              targetPath: tr("资源管理器粘贴"),
              transferredBytes: 0,
              totalBytes: 0,
              status: "running",
              createdAt: Date.now(),
            },
          ],
        };
      });
      return;
    }
    updateTransferTask(payload.taskId, {
      status: payload.status === "completed" ? "completed" : "failed",
      error: payload.error ?? undefined,
    });
  });

  function createTransferTasksForTab(tabId: string, tasks: FileTransferTaskDraft[]): string[] {
    if (tasks.length === 0) {
      return [];
    }
    const createdAt = Date.now();
    const nextTasks: FileTransferTask[] = tasks.map((task, index) => ({
      ...task,
      id: crypto.randomUUID(),
      transferredBytes: 0,
      totalBytes: task.totalBytes ?? 0,
      status: task.status ?? "running",
      createdAt: createdAt + index,
    }));
    setTransferTasksByTabId((items) => ({
      ...items,
      [tabId]: [...(items[tabId] ?? []), ...nextTasks],
    }));
    return nextTasks.map((task) => task.id);
  }

  function updateTransferTask(id: string, patch: Partial<FileTransferTask>, tabId?: string) {
    setTransferTasksByTabId((items) => {
      for (const key of tabId ? [tabId] : Object.keys(items)) {
        const tasks = items[key];
        const index = tasks?.findIndex((task) => task.id === id) ?? -1;
        if (index < 0) continue;
        const next = tasks.slice();
        next[index] = { ...tasks[index], ...patch };
        return { ...items, [key]: next };
      }
      return items;
    });
  }

  function updateTransferTaskForTab(tabId: string, id: string, patch: Partial<FileTransferTask>) {
    updateTransferTask(id, patch, tabId);
  }

  function removeTransferTask(tabId: string, id: string) {
    setTransferTasksByTabId((items) => ({
      ...items,
      [tabId]: (items[tabId] ?? []).filter((task) => task.id !== id),
    }));
  }

  function clearFinishedTransferTasks(tabId: string) {
    setTransferTasksByTabId((items) => ({
      ...items,
      [tabId]: (items[tabId] ?? []).filter((task) => task.status === "running" || task.status === "queued"),
    }));
  }

  async function cancelTransferTask(tabId: string, id: string) {
    markTransferCancelled(id);
    updateTransferTaskForTab(tabId, id, { status: "cancelled" });
    await invoke<boolean>("file_transfer_cancel", { taskId: id }).catch(() => false);
  }

  function removeTabTransfers(tabIds: string[]) {
    const ids = new Set(tabIds);
    setTransferTasksByTabId((items) =>
      Object.fromEntries(Object.entries(items).filter(([id]) => !ids.has(id))),
    );
  }
  return {
    transferTasksByTabId,
    createTransferTasksForTab,
    updateTransferTaskForTab,
    removeTransferTask,
    clearFinishedTransferTasks,
    cancelTransferTask,
    removeTabTransfers,
  };
}
