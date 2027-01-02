import { localizeMessage, tr } from "../i18n";
import { invoke } from "@tauri-apps/api/core";
import { App, Button, Space, Typography } from "antd";
import type { HookAPI } from "antd/es/modal/useModal";
import { useEffect, useRef, useState } from "react";
import type { ConnectionPayload, RemoteFileEntry, RemoteFileList } from "../types";
import { copyRemoteFilesToOsClipboard } from "./osClipboard";
import { notifyRemoteFileChange } from "./remoteFileActions";
import { isRemotePathInside, joinRemotePath, parentRemotePath } from "./remoteFiles";

export type RemoteClipboardState = {
  mode: "copy" | "cut";
  files: RemoteFileEntry[];
};

export type PasteConflictResolution = "overwrite" | "rename" | "cancel";
export const PASTE_CANCELLED = "PASTE_CANCELLED";

type PasteRemoteClipboardOptions = {
  connection: ConnectionPayload;
  clipboard: RemoteClipboardState;
  targetDir: string;
  targetFiles: RemoteFileEntry[];
  resolveConflict: (name: string) => Promise<PasteConflictResolution>;
  onComplete: (file: RemoteFileEntry) => void;
  onWarning: (warning: string) => void;
};

export function useRemoteFileClipboard(connection: ConnectionPayload | undefined, modal: HookAPI) {
  const { message } = App.useApp();
  const [clipboard, setClipboard] = useState<RemoteClipboardState | null>(null);
  const pasting = useRef(false);
  useEffect(() => setClipboard(null), [connection?.host, connection?.port, connection?.username, connection?.authType]);

  function copy(files: RemoteFileEntry[], mode: "copy" | "cut") {
    if (!files.length) return;
    setClipboard({ mode, files });
    if (mode === "cut" || !connection) {
      message.success(mode === "cut" ? tr("已剪切") : tr("已复制"));
      return;
    }
    void copyRemoteFilesToOsClipboard(connection, files)
      .then((copied) => message.success(copied ? tr("已复制。可在远程粘贴，或在桌面/文件夹中粘贴以下载。") : tr("已复制")))
      .catch(() => message.success(tr("已复制")));
  }

  async function paste(targetDir: string, refresh: (paths: string[]) => Promise<void>) {
    if (!connection || !clipboard || pasting.current) return false;
    pasting.current = true;
    const completed: RemoteFileEntry[] = [];
    try {
      const target = await invoke<RemoteFileList>("file_list", { request: { connection, path: targetDir } });
      await pasteRemoteClipboardItems({
        connection, clipboard, targetDir: target.path, targetFiles: target.items,
        resolveConflict: (name) => askPasteConflictResolution(modal, name),
        onComplete: (file) => completed.push(file),
        onWarning: (warning) => message.warning(warning),
      });
      message.success(tr("粘贴完成"));
      return true;
    } catch (error) {
      if (error === PASTE_CANCELLED) message.info(tr("已取消粘贴"));
      else message.error(localizeMessage(String(error)));
      return false;
    } finally {
      if (completed.length && clipboard.mode === "cut") {
        const remaining = clipboard.files.slice(completed.length);
        setClipboard((current) => {
          if (current !== clipboard) return current;
          return remaining.length ? { mode: "cut", files: remaining } : null;
        });
      }
      try {
        if (completed.length) {
          const parents = clipboard.mode === "cut" ? completed.map((file) => parentRemotePath(file.path)) : [];
          await refresh([...new Set([targetDir, ...parents])]);
        }
      } catch (error) {
        message.error(localizeMessage(String(error)));
      } finally {
        pasting.current = false;
      }
    }
  }

  return { clipboard, copy, paste };
}

export async function pasteRemoteClipboardItems({
  connection,
  clipboard,
  targetDir,
  targetFiles,
  resolveConflict,
  onComplete,
  onWarning,
}: PasteRemoteClipboardOptions) {
  const reservedNames = new Set(targetFiles.map((item) => item.name));

  for (const sourceFile of clipboard.files) {
    if (sourceFile.kind === "directory" && isRemotePathInside(targetDir, sourceFile.path)) {
      throw new Error(tr("不能将 {0} 复制或移动到自身内部", sourceFile.name));
    }

    const conflict = reservedNames.has(sourceFile.name);
    const resolution = conflict ? await resolveConflict(sourceFile.name) : undefined;
    if (resolution === "cancel") {
      throw PASTE_CANCELLED;
    }
    const targetName =
      conflict && resolution === "rename"
        ? nextAvailableRemoteName(sourceFile.name, reservedNames)
        : sourceFile.name;
    const targetPath = joinRemotePath(targetDir, targetName);
    reservedNames.add(targetName);

    if (sourceFile.path === targetPath) {
      onComplete(sourceFile);
      continue;
    }

    if (clipboard.mode === "copy") {
      await invoke("file_copy", {
        request: {
          connection,
          sourcePath: sourceFile.path,
          targetPath,
          overwrite: resolution === "overwrite",
        },
      });
    } else {
      const warning = await invoke<string | null>("file_rename", {
        request: { connection, oldPath: sourceFile.path, newPath: targetPath, overwrite: resolution === "overwrite" },
      });
      notifyRemoteFileChange(connection, sourceFile, targetPath);
      if (warning) onWarning(warning);
    }
    onComplete(sourceFile);
  }
}

function nextAvailableRemoteName(name: string, reservedNames: Set<string>) {
  let index = 1;
  let candidate = withCopySuffix(name, index);
  while (reservedNames.has(candidate)) {
    index += 1;
    candidate = withCopySuffix(name, index);
  }
  return candidate;
}

function withCopySuffix(name: string, index: number) {
  const suffix = ` (${index})`;
  const dotIndex = name.lastIndexOf(".");
  if (dotIndex <= 0) {
    return `${name}${suffix}`;
  }
  return `${name.slice(0, dotIndex)}${suffix}${name.slice(dotIndex)}`;
}

export function askPasteConflictResolution(modal: HookAPI, name: string) {
  return new Promise<PasteConflictResolution>((resolve) => {
    const dialog = modal.confirm({
      title: tr("目标已存在同名文件"),
      content: tr("{0} 已存在。请选择覆盖、自动添加 (1)，或取消本次粘贴。", name),
      closable: true,
      maskClosable: true,
      okButtonProps: { style: { display: "none" } },
      cancelButtonProps: { style: { display: "none" } },
      footer: (
        <Space className="clipboard-conflict-actions">
          <Button
            onClick={() => {
              dialog.destroy();
              resolve("rename");
            }}
          >
            {tr("加 (1)")}
          </Button>
          <Button
            danger
            onClick={() => {
              dialog.destroy();
              resolve("overwrite");
            }}
          >
            {tr("覆盖")}
          </Button>
          <Button
            type="primary"
            onClick={() => {
              dialog.destroy();
              resolve("cancel");
            }}
          >
            {tr("取消")}
          </Button>
        </Space>
      ),
      onCancel: () => resolve("cancel"),
    });
  });
}

export function deleteConfirmationContent(files: RemoteFileEntry[]) {
  const previewLimit = 6;
  const previewFiles = files.slice(0, previewLimit);
  const remainingCount = files.length - previewFiles.length;

  return (
    <div className="delete-confirmation-content">
      <Typography.Text type="secondary">{tr("此操作会删除以下文件和文件夹。")}</Typography.Text>
      <ul>
        {previewFiles.map((file) => (
          <li key={file.path}>
            <Typography.Text>{file.name}</Typography.Text>
            <Typography.Text type="secondary">{file.kind === "directory" ? tr("文件夹") : tr("文件")}</Typography.Text>
          </li>
        ))}
      </ul>
      {remainingCount > 0 ? (
        <Typography.Text type="secondary">{tr("另有 {0} 项未显示。", remainingCount)}</Typography.Text>
      ) : null}
    </div>
  );
}
