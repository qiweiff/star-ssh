const STORAGE_PREFIX = "star-ssh:v1:";

export function readStoredValue<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(`${STORAGE_PREFIX}${key}`);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function writeStoredValue(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(`${STORAGE_PREFIX}${key}`, JSON.stringify(value));
    return true;
  } catch {
    // Persistence is best-effort. A full or unavailable WebView store must not
    // interrupt SSH and file operations.
    return false;
  }
}

export function removeStoredValue(key: string): boolean {
  try {
    localStorage.removeItem(`${STORAGE_PREFIX}${key}`);
    return true;
  } catch {
    return false;
  }
}

export function connectionStorageKey(
  prefix: string,
  connection: { host: string; port: number; username: string },
) {
  return `${prefix}:${encodeURIComponent(connection.username)}@${encodeURIComponent(connection.host)}:${connection.port}`;
}

export function fileManagerConnectionKey(
  connection: { host: string; port: number; username: string; authType: string },
) {
  return [connection.host, connection.port, connection.username, connection.authType].join("\u0000");
}
