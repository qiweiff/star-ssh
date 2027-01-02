import { tr } from "../i18n";
import type { ConnectionPayload, RemoteFileEntry } from "../types";
import { connectionStorageKey, fileManagerConnectionKey, readStoredValue } from "./appStorage";
import { parentRemotePath } from "./remoteFiles";

export type RemotePathMode = "file" | "directory";

type StoredFileManagerPath = {
  connectionKey: string;
  path: string;
};

export function remotePathName(path: string) {
  const normalized = path.replace(/\/+$/, "");
  if (!normalized || normalized === "/") {
    return "/";
  }
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

export function remotePathCrumbs(path: string) {
  const normalized = !path || path === "." ? "" : path === "/" ? "/" : path.replace(/\/+$/, "");
  if (!normalized || normalized === "/") {
    return [{ label: "/", path: "/" }];
  }
  const parts = normalized.split("/").filter(Boolean);
  const crumbs = [{ label: "/", path: "/" }];
  let current = "";
  for (const part of parts) {
    current += `/${part}`;
    crumbs.push({ label: part, path: current });
  }
  return crumbs;
}

export function readStoredFileManagerPath(
  connection?: Pick<ConnectionPayload, "host" | "port" | "username" | "authType">,
) {
  if (!connection) {
    return undefined;
  }
  const snapshot = readStoredValue<StoredFileManagerPath | undefined>(
    connectionStorageKey("file-manager", connection),
    undefined,
  );
  if (snapshot?.connectionKey !== fileManagerConnectionKey(connection)) return undefined;
  const path = snapshot.path?.trim();
  if (!path || path === ".") {
    return undefined;
  }
  return path;
}

export function remotePathPickerFallbacks(input: {
  value?: string;
  fileManagerPath?: string;
}) {
  const requested = input.value?.trim() ?? "";
  const paths: string[] = [];
  const push = (path?: string) => {
    const next = path?.trim();
    if (!next || paths.includes(next)) {
      return;
    }
    paths.push(next);
  };

  push(requested);
  if (requested.startsWith("/") && requested !== "/") {
    push(parentRemotePath(requested));
  }
  push(input.fileManagerPath);
  push(".");
  push("/");
  return paths;
}

export function remotePathMatchesAccept(name: string, accept?: string[]) {
  if (!accept?.length) {
    return true;
  }
  const lower = name.toLowerCase();
  return accept.some((extension) => lower.endsWith(extension.toLowerCase()));
}

export function isRemoteDirectoryKind(kind: RemoteFileEntry["kind"] | string) {
  return kind === "directory";
}

export function pickerConfirmPath(options: {
  mode: RemotePathMode;
  currentPath: string;
  selected?: Pick<RemoteFileEntry, "kind" | "path"> | null;
}) {
  if (options.mode === "directory") {
    return options.currentPath || undefined;
  }
  if (!options.selected || isRemoteDirectoryKind(options.selected.kind)) {
    return undefined;
  }
  return options.selected.path;
}

export function isRemoteFolderNameValid(name: string) {
  const trimmed = name.trim();
  return Boolean(trimmed) && !/[\\/]/.test(trimmed) && trimmed !== "." && trimmed !== "..";
}

export function unusedRemoteFolderName(
  existingNames: string[],
  base = tr("新建文件夹"),
) {
  const taken = new Set(existingNames.map((name) => name.toLowerCase()));
  if (!taken.has(base.toLowerCase())) {
    return base;
  }
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${base} (${index})`;
    if (!taken.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return `${base} (${Date.now()})`;
}
