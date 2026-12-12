import type { ConnectionPayload, TerminalPane } from "../types";

export const SSH_CONNECTION_CANCELLED = "SSH connection was cancelled";

const cancelledConnectionErrors = [
  SSH_CONNECTION_CANCELLED,
  "SSH authentication was cancelled by the user",
  "SSH authentication prompt was closed",
];

export function connectedTerminalSessionId(
  panes: Array<Pick<TerminalPane, "sessionId">>,
) {
  return panes.find((pane) => pane.sessionId)?.sessionId ?? null;
}

export function isSshConnectionCancellation(message: string) {
  return cancelledConnectionErrors.some((fragment) => message.includes(fragment));
}

export function workspaceSession(panes: TerminalPane[], activeId: string) {
  return panes.find((pane) => pane.id === activeId && pane.sessionId) ?? panes.find((pane) => pane.sessionId);
}

export function connectionTarget(connection: ConnectionPayload) {
  return `${connection.username}@${connection.host}:${connection.port}`;
}

export function cancelledConnectionError() {
  return new Error(SSH_CONNECTION_CANCELLED);
}

export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(cancelledConnectionError());
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(cancelledConnectionError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
