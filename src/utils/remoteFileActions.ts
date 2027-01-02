import { localizeMessage, tr } from "../i18n";
import { invoke } from "@tauri-apps/api/core";
import type { ConnectionPayload, RemoteFileEntry } from "../types";
import { joinRemotePath, normalizeRemotePath, parentRemotePath } from "./remoteFiles";

// File panes and editors can live in different tabs for the same account.
type FileChangeListener = (file: RemoteFileEntry, newPath?: string) => void;
const fileListeners = new Map<string, Set<FileChangeListener>>();

export function remoteFileTarget({ host, port, username }: ConnectionPayload) {
  return JSON.stringify([host, port, username]);
}

export function observeRemoteFileChanges(target: string, listener: FileChangeListener) {
  const listeners = fileListeners.get(target) ?? new Set<FileChangeListener>();
  fileListeners.set(target, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) fileListeners.delete(target);
  };
}

export function notifyRemoteFileChange(connection: ConnectionPayload, file: RemoteFileEntry, newPath?: string) {
  fileListeners.get(remoteFileTarget(connection))?.forEach((listener) => listener(file, newPath));
}

export type RemoteFileActionType =
  | "createFolder"
  | "createFile"
  | "rename"
  | "delete";

export type RemoteFileActionResult = {
  message: string;
  newPath?: string;
};

type RemoteFileActionRequest = {
  connection: ConnectionPayload;
  type: RemoteFileActionType;
  file: RemoteFileEntry;
  value: string;
};

export function isFileWriteConflict(error: unknown) {
  return typeof error === "object" && error !== null && "kind" in error && error.kind === "conflict";
}

export function fileWriteErrorMessage(error: unknown): string {
  if (isFileWriteConflict(error)) return tr("远端配置已变更，请刷新后重新应用修改");
  if (typeof error === "object" && error !== null && "message" in error) return localizeMessage(String(error.message));
  return localizeMessage(String(error));
}

export function remoteFileActionInitialValue(
  type: RemoteFileActionType,
  file: RemoteFileEntry,
) {
  if (type === "rename") {
    return file.name;
  }
  return "";
}

export function isRemotePathAffectedByFile(file: RemoteFileEntry, path: string) {
  const filePath = normalizeRemotePath(file.path);
  const target = normalizeRemotePath(path);
  if (file.kind !== "directory") {
    return target === filePath;
  }
  return target === filePath || target.startsWith(`${filePath}/`);
}

export async function runRemoteFileAction({
  connection,
  type,
  file,
  value,
}: RemoteFileActionRequest): Promise<RemoteFileActionResult | null> {
  const trimmedValue = value.trim();
  if (type !== "delete" && !trimmedValue) {
    return null;
  }

  if (type === "createFolder" || type === "createFile") {
    const basePath = file.kind === "directory" ? file.path : parentRemotePath(file.path);
    await invoke("file_create", {
      request: {
        connection,
        path: joinRemotePath(basePath, trimmedValue),
        isDirectory: type === "createFolder",
      },
    });
    return { message: type === "createFolder" ? tr("文件夹已创建") : tr("文件已创建") };
  }

  if (type === "rename") {
    const newPath = joinRemotePath(parentRemotePath(file.path), trimmedValue);
    await invoke("file_rename", {
      request: {
        connection,
        oldPath: file.path,
        newPath,
      },
    });
    notifyRemoteFileChange(connection, file, newPath);
    return { message: tr("已重命名"), newPath };
  }

  await invoke("file_delete", {
    request: {
      connection,
      path: file.path,
      isDirectory: file.kind === "directory",
    },
  });
  notifyRemoteFileChange(connection, file);
  return { message: tr("已删除") };
}
