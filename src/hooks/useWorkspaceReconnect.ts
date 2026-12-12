import { useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { TerminalTab } from "../types";
import { usePanelData } from "./usePanelData";

type PoolStatus = "disconnected" | "connecting" | "connected";

export function useWorkspaceReconnect(tab: TerminalTab | undefined, reconnectPane: (id: string) => Promise<void>) {
  // A live shell already proves the transport is up. With no local shells,
  // another tab, SFTP or an AI client can still hold this same pooled transport.
  const connection = tab?.terminalPanes.some((pane) => pane.sessionId || pane.connecting) ? undefined : tab?.connection;
  const read = useCallback(() => invoke<PoolStatus>("ssh_pool_status", { connection }), [connection]);
  const pool = usePanelData(connection, read, { pollMs: 2000 });
  if (!tab || !connection || pool.error || pool.data !== "disconnected") return undefined;
  return () => { void reconnectPane(tab.activeTerminalPaneId); };
}
