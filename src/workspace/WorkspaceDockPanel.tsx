import { App } from "antd";
import type { ReactNode } from "react";
import { CronPanel } from "../components/CronPanel";
import { DockerPanel } from "../components/DockerPanel";
import { EnvironmentManagerPanel } from "../components/EnvironmentManagerPanel";
import { HostManagerPanel } from "../components/HostManagerPanel";
import { PortForwardPanel } from "../components/PortForwardPanel";
import { ProcessManagerPanel } from "../components/ProcessManagerPanel";
import { ProgramsPanel } from "../components/ProgramsPanel";
import { ScriptLibraryPanel } from "../components/ScriptLibraryPanel";
import { SiteCertsPanel } from "../components/SiteCertsPanel";
import { SshManagementPanel } from "../components/SshManagementPanel";
import { SystemInfoPanel } from "../components/SystemInfoPanel";
import { TmuxPanel } from "../components/TmuxPanel";
import type { PanelDataStatus } from "../hooks/usePanelData";
import type {
  ConnectionPayload,
  RemoteEditorAfterSave,
  RemoteFileEntry,
  ScriptLibraryItem,
  TerminalPane,
} from "../types";
import type { WorkspaceSsh } from "../utils/workspaceReadiness";
import type { DockPanelKey, DockSide } from "../utils/workspaceTabs";
import {
  ENVIRONMENT_RELOAD_COMMAND,
  shellSingleQuote,
  TMUX_INSTALL_COMMAND,
  tmuxCreateSessionCommand,
} from "./terminalCommands";

type Props = {
  panel: DockPanelKey;
  side: DockSide;
  ssh: WorkspaceSsh;
  sshNotice: ReactNode;
  helperReady: boolean;
  helperNotice: ReactNode;
  scriptTarget?: TerminalPane;
  scripts: PanelDataStatus<ScriptLibraryItem[]>;
  openScriptManager: () => void;
  sendScript: (paneId: string, content: string) => Promise<void>;
  openFile: (file: RemoteFileEntry, afterSave?: RemoteEditorAfterSave) => void;
  openPath: (path: string) => void;
  openCommand: (title: string, command: string) => void;
  sendActive: (data: string) => Promise<void>;
  editConnection: (connection: ConnectionPayload, key?: { content: string; passphrase: string }) => void;
};

export function WorkspaceDockPanel({
  panel,
  side,
  ssh,
  sshNotice,
  helperReady,
  helperNotice,
  scriptTarget,
  scripts,
  openScriptManager,
  sendScript,
  openFile,
  openPath,
  openCommand,
  sendActive,
  editConnection,
}: Props) {
  const { message } = App.useApp();
  const installTmux = () => openCommand("安装 tmux", TMUX_INSTALL_COMMAND);
  const attachTmux = (name: string) =>
    openCommand(
      `tmux ${name}`,
      `export LANG="\${LANG:-C.UTF-8}" LC_ALL="\${LC_ALL:-C.UTF-8}" LC_CTYPE="\${LC_CTYPE:-C.UTF-8}"; tmux -u attach-session -t ${shellSingleQuote(name)}\r`,
    );
  if (panel === "scripts") {
    return (
      <ScriptLibraryPanel
        mode="use"
        side={side}
        state={scripts}
        connected={Boolean(scriptTarget?.sessionId)}
        onOpenManager={openScriptManager}
        onUseScript={(script) => {
          if (!scriptTarget?.sessionId) return;
          message.success(`正在执行脚本：${script.name}`);
          void sendScript(scriptTarget.id, script.content).catch((error) => message.error(String(error)));
        }}
      />
    );
  }
  if (panel === "site-certs") {
    return (
      <div className="site-certs-workspace">
        <SiteCertsPanel
          connection={ssh.status === "ready" && helperReady ? ssh.connection : undefined}
          remoteUnavailable={helperNotice}
          onOpenRemoteFile={openFile}
          onOpenRemotePath={openPath}
        />
      </div>
    );
  }
  if (ssh.status !== "ready") return sshNotice;
  const { connection, sessionId } = ssh;
  switch (panel) {
    case "hosts":
      return <HostManagerPanel connection={connection} />;
    case "environment":
      return (
        <EnvironmentManagerPanel
          connection={connection}
          onOpenFile={openFile}
          onReloadEnvironment={() => sendActive(ENVIRONMENT_RELOAD_COMMAND)}
        />
      );
    case "system":
      return helperReady ? <SystemInfoPanel connection={connection} /> : helperNotice;
    case "ssh-management":
      return (
        <SshManagementPanel
          connection={connection}
          onChangePassword={() => openCommand("修改账号密码", "passwd\r")}
          onEditConnection={() => editConnection(connection)}
          onConfigureKey={(content, passphrase) => editConnection(connection, { content, passphrase })}
        />
      );
    case "processes":
      return helperReady ? <ProcessManagerPanel connection={connection} /> : helperNotice;
    case "programs":
      return helperReady ? <ProgramsPanel connection={connection} /> : helperNotice;
    case "tmux":
      return (
        <TmuxPanel
          connection={connection}
          onAttach={(session) => attachTmux(session.name)}
          onInstall={installTmux}
          onCreateSession={(name) => openCommand(`tmux ${name}`, tmuxCreateSessionCommand(name))}
        />
      );
    case "cron":
      return <CronPanel connection={connection} onOpenPath={openPath} />;
    case "docker":
      return helperReady ? (
        <DockerPanel
          connection={connection}
          onOpenComposeFolder={openPath}
          onOpenRemotePath={openPath}
          onOpenRemoteFile={openFile}
          onExecContainer={(name) =>
            openCommand(`容器 ${name}`, `docker exec -it ${shellSingleQuote(name)} /bin/sh\r`)
          }
        />
      ) : (
        helperNotice
      );
    case "port-forwards":
      return <PortForwardPanel key={sessionId} sessionId={sessionId} />;
  }
}
