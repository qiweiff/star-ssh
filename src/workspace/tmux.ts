import { tr } from "../i18n";
import type { TerminalTab, TmuxSessionInfo } from "../types";
import { connectionTarget } from "../utils/terminalSessions";
import { shellSingleQuote } from "./terminalCommands";

// The child shell becomes the tmux client via exec. Its PID identifies this
// terminal in list-clients even when the user changes sessions inside tmux.
// The final OSC clears the binding on detach, exit or a failed attach.
export function tmuxAttachCommand(session: number) {
  if (!Number.isSafeInteger(session) || session < 0) throw new Error(tr("无效的 tmux 会话 ID"));
  const attach = 'printf "\\033]777;starssh-tmux;%s\\007" "$$"; exec tmux -u attach-session -t "$1"';
  return "sh -c " + shellSingleQuote(attach) + " sh '$" + session + "'; printf '\\033]777;starssh-tmux;0\\007'\r";
}

export function tmuxClientReader() {
  let tail = "";
  return (chunk: string) => {
    const text = tail + chunk;
    tail = text.slice(-40);
    const last = text.lastIndexOf("\x1b]777;starssh-tmux;");
    if (last < 0) return;
    const match = /^\x1b\]777;starssh-tmux;(\d+)\x07/.exec(text.slice(last));
    if (!match) return;
    tail = "";
    return Number(match[1]);
  };
}

export type TmuxTerminal = { tabId: string; paneId: string; clientPid?: number };

export function tmuxTerminals(tabs: TerminalTab[], target: string, sessions: TmuxSessionInfo[]) {
  const clients = new Map<number, number>();
  for (const session of sessions) {
    for (const pid of session.clientPids) clients.set(pid, session.id);
  }
  const result = new Map<number, TmuxTerminal>();
  for (const tab of tabs) {
    for (const pane of tab.terminalPanes) {
      if (!pane.tmux || !pane.connection || (!pane.sessionId && !pane.connecting)) continue;
      if (connectionTarget(pane.connection) !== target || pane.tmux.serverPid !== sessions[0]?.serverPid) continue;
      const { session, clientPid } = pane.tmux;
      // A newly opened client may not have appeared in the last poll yet.
      const current = (clientPid && clients.get(clientPid)) ?? session;
      result.set(current, { tabId: tab.id, paneId: pane.id, clientPid });
    }
  }
  return result;
}
