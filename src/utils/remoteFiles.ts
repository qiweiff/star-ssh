import { formatFileSize, formatFileTime } from "./fileDisplay";

export function normalizeRemotePath(path: string) {
  const trimmed = path.trim();
  if (!trimmed || trimmed === ".") {
    return trimmed || ".";
  }
  if (/^\/+$/.test(trimmed)) {
    return "/";
  }

  const collapsed = trimmed.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  return collapsed || "/";
}

export function remotePathsEqual(left: string, right: string) {
  return normalizeRemotePath(left) === normalizeRemotePath(right);
}

export function isRemotePathInside(path: string, folder: string) {
  const filePath = normalizeRemotePath(path);
  const folderPath = normalizeRemotePath(folder);
  if (!folderPath || folderPath === "/" || folderPath === ".") {
    return true;
  }
  return filePath === folderPath || filePath.startsWith(`${folderPath}/`);
}

export function parentRemotePath(path: string) {
  const normalized = normalizeRemotePath(path);
  if (!normalized || normalized === "/" || normalized === ".") {
    return "/";
  }

  const index = normalized.lastIndexOf("/");
  return index <= 0 ? "/" : normalized.slice(0, index);
}

export function joinRemotePath(path: string, name: string) {
  const base = normalizeRemotePath(path);
  const leaf = name.replace(/^\/+|\/+$/g, "");
  return base === "/" ? `/${leaf}` : `${base}/${leaf}`;
}

export function formatRemoteFileSize(size: number) {
  return formatFileSize(size);
}

export function formatRemoteFileTime(timestamp?: number) {
  return formatFileTime(timestamp);
}
