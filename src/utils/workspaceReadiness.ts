import type { ConnectionPayload, HelperSetup, TerminalTab } from "../types";
import { workspaceSession } from "./terminalSessions";

export type WorkspaceSsh =
  | { status: "ready"; connection: ConnectionPayload; sessionId: string }
  | { status: "connecting" | "disconnected" }
  | { status: "failed"; message: string };

type WorkspaceHelper =
  | { status: "ready" | "disabled" | "pending" }
  | { status: "setup"; setup: HelperSetup };

export function workspaceReadiness(tab: TerminalTab): { ssh: WorkspaceSsh; helper: WorkspaceHelper } {
  const sessionId = workspaceSession(tab.terminalPanes, tab.activeTerminalPaneId)?.sessionId;
  if (tab.connection && sessionId) {
    const setup = tab.helperSetup;
    return {
      ssh: { status: "ready", connection: tab.connection, sessionId },
      helper: !tab.connection.installStarSshHelper
        ? { status: "disabled" }
        : !setup
          ? { status: "pending" }
          : setup.status === "ready" ? { status: "ready" } : { status: "setup", setup },
    };
  }

  const activePane = tab.terminalPanes.find((pane) => pane.id === tab.activeTerminalPaneId);
  const error = activePane?.connectionError;
  const ssh = tab.terminalPanes.some((pane) => pane.connecting)
    ? { status: "connecting" } as const
    : error ? { status: "failed", message: error } as const
      : { status: "disconnected" } as const;
  return { ssh, helper: { status: "pending" } };
}
