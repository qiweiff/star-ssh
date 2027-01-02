import { getLocale } from "../i18n";
import type { LocalFileEntry, RemoteFileEntry } from "../types";

export type DisplayFileEntry = LocalFileEntry | RemoteFileEntry;

export function formatFileSize(size: number) {
  if (size < 1024) {
    return `${size} B`;
  }
  if (size < 1024 * 1024) {
    return `${(size / 1024).toFixed(1)} KB`;
  }
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

export function formatFileTime(timestamp?: number) {
  return timestamp ? new Date(timestamp * 1000).toLocaleString(getLocale()) : "";
}

function formatCompactFileDate(timestamp?: number) {
  if (!timestamp) {
    return "-";
  }

  const date = new Date(timestamp * 1000);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

export function formatFileSizeCell(file: DisplayFileEntry) {
  return file.kind === "directory" ? "" : formatFileSize(file.size);
}

export function compactFileInfo(file: RemoteFileEntry) {
  return [
    file.kind === "directory" ? "-" : formatFileSize(file.size),
    formatCompactFileDate(file.modifiedAt),
    file.permissions,
  ];
}
