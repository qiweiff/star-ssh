import { invoke } from "@tauri-apps/api/core";
import type { ConnectionPayload, DockerSystemDf } from "../../types";

// A disk scan may outlive a tab switch. Share only in-flight work, never cached
// results, so remounting a view cannot start another scan on the same server.
const pending = new Map<string, Promise<DockerSystemDf>>();
function dockerStorageKey(connection: ConnectionPayload) {
  return JSON.stringify([
    connection.host,
    connection.port,
    connection.username,
  ]);
}
export function requestDockerStorage(connection: ConnectionPayload) {
  const key = dockerStorageKey(connection);
  const existing = pending.get(key);
  if (existing) return existing;
  const request = invoke<DockerSystemDf>("docker_system_df", {
    request: { connection },
  }).finally(() => {
    if (pending.get(key) === request) pending.delete(key);
  });
  pending.set(key, request);
  return request;
}
