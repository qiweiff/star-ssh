import { tr } from "../i18n";
import type { ReactNode } from "react";
import { CronPanel } from "../components/CronPanel";
import { ClustersPanel } from "../components/clusters/ClustersPanel";
import { AppStorePanel, type CardProps } from "../components/app-store/AppStorePanel";
import type { NginxRequest } from "../components/app-store/store";
import { DockerPanel } from "../components/DockerPanel";
import { EnvironmentManagerPanel } from "../components/EnvironmentManagerPanel";
import { HostManagerPanel } from "../components/HostManagerPanel";
import { OverviewPanel } from "../components/overview/OverviewPanel";
import { PortForwardPanel } from "../components/PortForwardPanel";
import { ProcessManagerPanel } from "../components/ProcessManagerPanel";
import { ProgramsPanel } from "../components/ProgramsPanel";
import { ServerSettingsPanel } from "../components/ServerSettingsPanel";
import { SiteCertsPanel } from "../components/SiteCertsPanel";
import { SshManagementPanel } from "../components/SshManagementPanel";
import { TmuxPanel } from "../components/TmuxPanel";
import type {
  ConnectionPayload,
  RemoteEditorAfterSave,
  RemoteFileEntry,
  TerminalTab,
  TmuxSessionInfo,
} from "../types";
import type { WorkspaceSsh } from "../utils/workspaceReadiness";
import type { DockPanelKey } from "../utils/workspaceTabs";
import {
  ENVIRONMENT_RELOAD_COMMAND,
  shellSingleQuote,
  TMUX_INSTALL_COMMAND,
} from "./terminalCommands";

type Props = {
  panel: DockPanelKey;
  openStoreWorkspace: CardProps["openWorkspace"];
  useSyncServer: (url: string) => void;
  nginxRequest?: NginxRequest;
  onNginxRequestHandled: () => void;
  ssh: WorkspaceSsh;
  sshNotice: ReactNode;
  helperReady: boolean;
  helperNotice: ReactNode;
  openFile: (file: RemoteFileEntry, afterSave?: RemoteEditorAfterSave) => void;
  openPath: (path: string) => void;
  openCommand: (title: string, command: string) => void;
  openTmux: (session: TmuxSessionInfo, sessions: TmuxSessionInfo[]) => void;
  terminalTabs: TerminalTab[];
  sendActive: (data: string) => Promise<void>;
  editConnection: (connection: ConnectionPayload, key?: { id: string; passphrase: string }) => void;
};

export function WorkspaceDockPanel({
  panel,
  openStoreWorkspace,
  useSyncServer,
  nginxRequest,
  onNginxRequestHandled,
  ssh,
  sshNotice,
  helperReady,
  helperNotice,
  openFile,
  openPath,
  openCommand,
  openTmux,
  terminalTabs,
  sendActive,
  editConnection,
}: Props) {
  const installTmux = () => openCommand(tr("安装 tmux"), TMUX_INSTALL_COMMAND);
  if (panel === "app-store") {
    return <AppStorePanel
      sessionId={ssh.status === "ready" ? ssh.sessionId : undefined}
      key={ssh.status === "ready" && helperReady ? "ready" : "offline"}
      connection={ssh.status === "ready" && helperReady ? ssh.connection : undefined}
      notice={helperNotice}
      openWorkspace={openStoreWorkspace}
      useSyncServer={useSyncServer}
    />;
  }
  if (panel === "site-certs") {
    return (
      <div className="site-certs-workspace">
        <SiteCertsPanel
          nginxRequest={nginxRequest}
          onNginxRequestHandled={onNginxRequestHandled}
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
    case "overview":
      return helperReady ? <OverviewPanel key={sessionId} connection={connection} /> : helperNotice;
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
    case "server-settings":
      return helperReady ? <ServerSettingsPanel connection={connection} /> : helperNotice;
    case "ssh-management":
      return (
        <SshManagementPanel
          key={sessionId}
          sessionId={sessionId}
          connection={connection}
          onChangePassword={() => openCommand(tr("修改账号密码"), "passwd\r")}
          onEditConnection={() => editConnection(connection)}
          onConfigureKey={(id, passphrase) => editConnection(connection, { id, passphrase })}
        />
      );
    case "processes":
      return helperReady ? <ProcessManagerPanel connection={connection} /> : helperNotice;
    case "programs":
      return helperReady ? <ProgramsPanel connection={connection} /> : helperNotice;
    case "clusters":
      return helperReady ? <ClustersPanel key={sessionId} sessionId={sessionId} connection={connection} tabs={terminalTabs} /> : helperNotice;
    case "tmux":
      return (
        <TmuxPanel
          connection={connection}
          tabs={terminalTabs}
          onAttach={openTmux}
          onInstall={installTmux}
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
            openCommand(tr("容器 {0}", name), `docker exec -it ${shellSingleQuote(name)} /bin/sh\r`)
          }
        />
      ) : (
        helperNotice
      );
    case "port-forwards":
      return <PortForwardPanel key={sessionId} sessionId={sessionId} />;
  }
}
