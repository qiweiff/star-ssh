const STORAGE_PREFIX = "star-ssh:v1:";
const localWrites = new Set<(key: string, raw: string | null) => void>();

// The two desktop windows share localStorage. A storage event is sent to
// other windows only. Re-read the latest value for delayed events, and on
// focus in case a suspended WebView missed one.
export function watchStoredValue(key: string, apply: (value: unknown) => void) {
  const fullKey = STORAGE_PREFIX + key;
  let last: string | null | undefined;
  function refresh() {
    let raw: string | null;
    try {
      raw = localStorage.getItem(fullKey);
    } catch {
      return;
    }
    if (last === raw) return;
    last = raw;
    let value: unknown = null;
    try {
      if (raw) value = JSON.parse(raw);
    } catch {
      // Treat invalid data as missing, just as readStoredValue does.
    }
    apply(value);
  }
  function changed(event: StorageEvent) {
    if (event.key === null || event.key === fullKey) refresh();
  }
  function remember(written: string, raw: string | null) {
    if (written === key) last = raw;
  }
  localWrites.add(remember);
  window.addEventListener("storage", changed);
  window.addEventListener("focus", refresh);
  refresh();
  return () => {
    localWrites.delete(remember);
    window.removeEventListener("storage", changed);
    window.removeEventListener("focus", refresh);
  };
}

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
    const raw = JSON.stringify(value);
    localStorage.setItem(`${STORAGE_PREFIX}${key}`, raw);
    localWrites.forEach(remember => remember(key, raw));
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
    localWrites.forEach(remember => remember(key, null));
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
