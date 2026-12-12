import { invoke } from "@tauri-apps/api/core";
import type { ConnectionPayload, RemoteFileEntry } from "../types";
import { joinRemotePath, normalizeRemotePath, parentRemotePath } from "./remoteFiles";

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
  if (isFileWriteConflict(error)) return "远端配置已变更，请刷新后重新应用修改";
  if (typeof error === "object" && error !== null && "message" in error) return String(error.message);
  return String(error);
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
    return { message: type === "createFolder" ? "文件夹已创建" : "文件已创建" };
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
    return { message: "已重命名", newPath };
  }

  await invoke("file_delete", {
    request: {
      connection,
      path: file.path,
      isDirectory: file.kind === "directory",
    },
  });
  return { message: "已删除" };
}
