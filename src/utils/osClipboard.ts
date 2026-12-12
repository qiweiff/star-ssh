import { invoke } from "@tauri-apps/api/core";
import type { ConnectionPayload, RemoteFileEntry } from "../types";

function copyableOsClipboardFiles(files: RemoteFileEntry[]) {
  return files.filter((file) => file.kind === "file" || file.kind === "directory");
}

export async function copyRemoteFilesToOsClipboard(
  connection: ConnectionPayload,
  files: RemoteFileEntry[],
) {
  const items = copyableOsClipboardFiles(files);
  if (items.length === 0) {
    return false;
  }

  await invoke("copy_remote_files_to_os_clipboard", {
    request: {
      connection,
      files: items.map((file) => ({
        name: file.name,
        path: file.path,
        isDirectory: file.kind === "directory",
        size: file.size,
      })),
    },
  });
  return true;
}
