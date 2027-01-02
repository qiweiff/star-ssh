import { tr } from "../i18n";
import { useEffect, useRef, useState, type SetStateAction } from "react";
import { needsScriptDraft, scriptLines } from "../utils/scriptLibrary";
import { TerminalOutput } from "../utils/terminalOutput";
import { Channel, invoke } from "@tauri-apps/api/core";
import type {
  ConnectionPayload,
  HelperSetup,
  InstallHelperResult,
  RemoteDataDirInfo,
  TerminalEvent,
  TerminalPane,
  TerminalTab,
  TmuxSessionInfo,
  SavedConnection,
} from "../types";
import { appErrorMessage, errorText } from "../utils/errors";
import { tmuxAttachCommand, tmuxClientReader, tmuxTerminals } from "../workspace/tmux";
import { readStoredValue, writeStoredValue } from "../utils/appStorage";
import {
  connectedTerminalSessionId,
  connectionTarget,
  isSshConnectionCancellation,
  raceAbort,
  workspaceSession,
} from "../utils/terminalSessions";

import {
  missingConnectionOutput,
  numberDefaultTerminals,
  readyOutput,
  reconnectHint,
  terminalWorkspaceSnapshot,
  restoreTerminalWorkspace,
  type StoredTerminalWorkspace,
} from "../workspace/terminalStorage";

const terminalRows = 30;
const terminalCols = 120;
const reconnectDelays = [1000, 3000, 8000];

type ConfirmApi = {
  confirm: (config: {
    title: string;
    content: string;
    okText: string;
    cancelText: string;
    okButtonProps?: { danger?: boolean };
    onOk: () => Promise<void>;
  }) => void;
};

type TerminalSize = {
  cols: number;
  rows: number;
};

type UseTerminalTabsOptions = {
  modal: ConfirmApi;
  onConnectStarted?: () => void;
  onConnectSuccess: () => void;
  onConnectError: (message: string) => void;
};

function withTerminalPanes(tab: TerminalTab, terminalPanes: TerminalPane[]): TerminalTab {
  const session = workspaceSession(terminalPanes, tab.activeTerminalPaneId);
  const connection = session?.connection ?? tab.connection;
  const target = session?.connection ? connectionTarget(session.connection) : tab.target;
  return {
    ...tab,
    connection,
    target,
    title: tab.title === (tab.connection?.name?.trim() || tab.target) ? connection?.name?.trim() || target : tab.title,
    terminalPanes,
    helperSetup: session && target === tab.target && connection?.installStarSshHelper ? tab.helperSetup : undefined,
  };
}

function shellInputForCd(path: string) {
  return `cd '${path.replace(/'/g, "'\\''")}'\r`;
}

function createConnectAttemptId() {
  return crypto.randomUUID();
}

export function useTerminalTabs({
  modal,
  onConnectStarted,
  onConnectSuccess,
  onConnectError,
}: UseTerminalTabsOptions) {
  const nextTabIdRef = useRef(1);
  const nextPaneIdRef = useRef(1);
  const terminalPaneSizesRef = useRef(new Map<string, TerminalSize>());
  const reconnectAttemptsRef = useRef(new Map<string, number>());
  const reconnectTimersRef = useRef(new Map<string, number>());
  const connectControllersRef = useRef(new Map<string, AbortController>());
  const helperInstallsRef = useRef(
    new Map<string, Promise<InstallHelperResult>>(),
  );
  const workspaceRestoredRef = useRef(false);
  const tabsRef = useRef<TerminalTab[]>([]);
  const dirtyEditorTabs = useRef(new Set<string>()).current;
  const [tabs, setTabsState] = useState<TerminalTab[]>([]);
  const [activeTabId, setActiveTabIdState] = useState("");
  const activeTabIdRef = useRef(activeTabId);
  function setActiveTabId(id: string) {
    activeTabIdRef.current = id;
    setActiveTabIdState(id);
  }
  function setTabs(update: SetStateAction<TerminalTab[]>) {
    const next =
      typeof update === "function" ? update(tabsRef.current) : update;
    tabsRef.current = next;
    setTabsState(next);
  }
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0];

  useEffect(() => {
    for (const tab of tabs) {
      if (tab.connection?.installStarSshHelper && !tab.helperSetup && connectedTerminalSessionId(tab.terminalPanes)) {
        void prepareStarSshHelper(tab.id);
      }
    }
  }, [tabs]);

  function persistWorkspace() {
    if (!workspaceRestoredRef.current) return;
    writeStoredValue(
      "workspace:terminals",
      terminalWorkspaceSnapshot(activeTabIdRef.current, tabsRef.current),
    );
  }

  useEffect(() => {
    if (!workspaceRestoredRef.current) return;
    const timer = window.setTimeout(persistWorkspace, 250);
    window.addEventListener("pagehide", persistWorkspace);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pagehide", persistWorkspace);
    };
  }, [tabs, activeTabId]);

  function restoreWorkspace(savedConnections: SavedConnection[], restoreOnStartup = true) {
    if (workspaceRestoredRef.current) return;
    workspaceRestoredRef.current = true;
    if (!restoreOnStartup) return;
    const stored = readStoredValue<StoredTerminalWorkspace | null>(
      "workspace:terminals",
      null,
    );
    const restored = restoreTerminalWorkspace(stored, savedConnections);
    if (!restored) return;
    nextTabIdRef.current = Math.max(nextTabIdRef.current, restored.nextTabId);
    nextPaneIdRef.current = Math.max(nextPaneIdRef.current, restored.nextPaneId);
    setTabs(restored.tabs);
    setActiveTabId(restored.activeTabId);
  }

  function handleSessionClosed(tabId: string, paneId: string) {
    updatePane(tabId, paneId, (pane) => ({
      ...pane,
      tmux: undefined,
      connecting: false,
      connectAttemptId: undefined,
      sessionId: null,
      output: pane.output.append("\r\n\u001b[33m" + tr("连接意外关闭，正在准备自动重连...") + "\u001b[0m\r\n"),
    }));
    scheduleReconnect(paneId);
  }

  useEffect(() => () => {
    reconnectTimersRef.current.forEach((timer) => window.clearTimeout(timer));
    reconnectTimersRef.current.clear();
  }, []);

  function scheduleReconnect(paneId: string) {
    if (reconnectTimersRef.current.has(paneId)) return;
    const attempt = reconnectAttemptsRef.current.get(paneId) ?? 0;
    if (attempt >= reconnectDelays.length) {
      const tab = tabsRef.current.find((item) =>
        item.terminalPanes.some((pane) => pane.id === paneId),
      );
      if (tab) {
        updatePane(tab.id, paneId, (pane) => ({
          ...pane,
          output: pane.output.append(
            "\r\n\u001b[31m" + tr("自动重连失败。{0}", reconnectHint()) + "\u001b[0m\r\n",
          ),
        }));
      }
      return;
    }
    reconnectAttemptsRef.current.set(paneId, attempt + 1);
    const timer = window.setTimeout(() => {
      reconnectTimersRef.current.delete(paneId);
      void reconnectPane(paneId, { automatic: true });
    }, reconnectDelays[attempt]);
    reconnectTimersRef.current.set(paneId, timer);
  }

  function createTerminalPane(title: string, path?: string): TerminalPane {
    const id = `pane-${nextPaneIdRef.current}`;
    nextPaneIdRef.current += 1;

    return {
      id,
      title,
      path,
      sessionId: null,
      output: new TerminalOutput(readyOutput()),
      connecting: false,
    };
  }

  function createTerminalTab(title: string, target: string): TerminalTab {
    const id = `tab-${nextTabIdRef.current}`;
    nextTabIdRef.current += 1;
    const pane = { ...createTerminalPane(tr("终端")), shellNumber: 1 };

    return {
      id,
      title,
      target,
      connection: undefined,
      terminalPanes: [pane],
      activeTerminalPaneId: pane.id,
    };
  }

  function updatePane(
    tabId: string,
    paneId: string,
    updater: (pane: TerminalPane) => TerminalPane,
  ) {
    setTabs((currentTabs) =>
      currentTabs.map((tab) => {
        if (tab.id !== tabId) {
          return tab;
        }

        const terminalPanes = tab.terminalPanes.map((pane) =>
          pane.id === paneId ? updater(pane) : pane,
        );
        return withTerminalPanes(tab, terminalPanes);
      }),
    );
  }

  function findPane(paneId: string) {
    for (const tab of tabsRef.current) {
      const pane = tab.terminalPanes.find((item) => item.id === paneId);
      if (pane) return pane;
    }
  }

  function abortPaneConnect(paneId: string) {
    connectControllersRef.current.get(paneId)?.abort();
    const timer = reconnectTimersRef.current.get(paneId);
    if (timer !== undefined) window.clearTimeout(timer);
    reconnectTimersRef.current.delete(paneId);
    reconnectAttemptsRef.current.delete(paneId);
  }

  function removeTabs(tabIds: string[]) {
    const ids = new Set(tabIds);
    const currentTabs = tabsRef.current;
    const firstRemovedIndex = currentTabs.findIndex((tab) => ids.has(tab.id));
    if (firstRemovedIndex < 0) return;
    currentTabs
      .filter((tab) => ids.has(tab.id))
      .flatMap((tab) => tab.terminalPanes)
      .forEach((pane) => {
        terminalPaneSizesRef.current.delete(pane.id);
        reconnectAttemptsRef.current.delete(pane.id);
        const timer = reconnectTimersRef.current.get(pane.id);
        if (timer !== undefined) {
          window.clearTimeout(timer);
          reconnectTimersRef.current.delete(pane.id);
        }
      });
    const nextTabs = currentTabs.filter((tab) => !ids.has(tab.id));
    setTabs(nextTabs);
    if (ids.has(activeTabIdRef.current)) {
      const nextActiveIndex = Math.max(0, firstRemovedIndex - 1);
      setActiveTabId(nextTabs[nextActiveIndex]?.id ?? nextTabs[0]?.id ?? "");
    }
  }

  async function disconnectSessionsForTabs(tabIds: string[]) {
    const ids = new Set(tabIds);
    const panes = tabsRef.current
      .filter((tab) => ids.has(tab.id))
      .flatMap((tab) => tab.terminalPanes);
    panes.forEach((pane) => abortPaneConnect(pane.id));
    const sessions = panes.map((pane) => pane.sessionId).filter((id): id is string => Boolean(id));
    removeTabs(tabIds);

    await Promise.all([
      cancelConnectAttempts(panes),
      ...sessions.map((sessionId) => invoke("ssh_disconnect", { sessionId })),
    ]);
  }

  async function cancelConnectAttempts(panes: TerminalPane[]) {
    await Promise.all(
      panes
        .map((pane) => pane.connectAttemptId)
        .filter((attemptId): attemptId is string => Boolean(attemptId))
        .map((attemptId) => invoke("ssh_cancel_connect", { attemptId })),
    );
  }

  async function closeTabs(
    tabIds: string[],
    onClosed?: (closedTabIds: string[]) => void,
  ) {
    const requestedIds = new Set(tabIds);
    const closeTargets = tabsRef.current.filter((tab) => requestedIds.has(tab.id));
    if (!closeTargets.length) {
      return;
    }
    const ids = closeTargets.map((tab) => tab.id);

    const connectedTabs = closeTargets.filter((tab) =>
      connectedTerminalSessionId(tab.terminalPanes),
    );
    async function close() {
      try {
        await disconnectSessionsForTabs(ids);
      } finally {
        // The tabs have already been removed locally, even if SSH cleanup fails.
        onClosed?.(ids);
      }
    }
    const unsaved = ids.filter((id) => dirtyEditorTabs.has(id)).length;
    if (!connectedTabs.length && !unsaved) return close();

    modal.confirm({
      title: unsaved ? tr("关闭含未保存修改的标签页？") : tr("断开连接？"),
      content: [
        tr("将关闭 {0} 个标签页。", ids.length),
        connectedTabs.length ? tr("将断开 {0} 个连接。", connectedTabs.length) : "",
        unsaved ? tr("其中 {0} 个标签页有未保存的修改，关闭后将丢失。", unsaved) : "",
      ].join(""),
      okText: unsaved ? tr("放弃修改并关闭") : tr("断开并关闭"),
      cancelText: tr("取消"),
      okButtonProps: { danger: true },
      onOk: close,
    });
  }

  function renameTab(tabId: string, title: string) {
    const nextTitle = title.trim();
    if (!nextTitle) {
      return;
    }

    setTabs((currentTabs) =>
      currentTabs.map((tab) =>
        tab.id === tabId ? { ...tab, title: nextTitle } : tab,
      ),
    );
  }

  function copyTab(tabId: string) {
    const tab = tabsRef.current.find((item) => item.id === tabId);
    if (!tab) {
      return;
    }

    if (tab.connection) {
      void connect(tab.connection, { title: tab.title });
      return;
    }

    const nextTab = createTerminalTab(tab.title, tab.target);
    nextTab.connectionId = tab.connectionId;
    nextTab.terminalPanes[0].output = new TerminalOutput(missingConnectionOutput(tab.connectionId));
    setTabs((currentTabs) => [...currentTabs, nextTab]);
    setActiveTabId(nextTab.id);
  }

  async function connect(
    values: ConnectionPayload,
    opts?: { title?: string },
  ) {
    const target = connectionTarget(values);
    const tab = createTerminalTab(
      opts?.title ?? (values.name?.trim() || target),
      target,
    );
    const connectAttemptId = createConnectAttemptId();
    const abort = new AbortController();
    const pane = {
      ...tab.terminalPanes[0],
      connecting: true,
      connectAttemptId,
      output: new TerminalOutput(
        "\u001b[36m" + tr("正在连接 {0}...", target) + "\u001b[0m\r\n",
      ),
    };
    const nextTab = {
      ...tab,
      connection: values,
      terminalPanes: [pane],
      activeTerminalPaneId: pane.id,
    };

    connectControllersRef.current.set(pane.id, abort);
    setTabs((currentTabs) => [...currentTabs, nextTab]);
    setActiveTabId(tab.id);
    onConnectStarted?.();

    try {
      const session = await raceAbort(
        createSshSession(values, tab.id, pane.id, connectAttemptId),
        abort.signal,
      );
      if (!session || findPane(pane.id)?.sessionId !== session.sessionId) return false;

      onConnectSuccess();
      return true;
    } catch (error) {
      reportConnectionFailure(tab.id, pane.id, error);
      return false;
    } finally {
      connectControllersRef.current.delete(pane.id);
    }
  }

  function reportConnectionFailure(tabId: string, paneId: string, error: unknown) {
    const cancelled = isSshConnectionCancellation(String(error));
    const errorMessage = cancelled
      ? tr("SSH 连接已取消。")
      : appErrorMessage(error);
    updatePane(tabId, paneId, (currentPane) => ({
      ...currentPane,
      tmux: undefined,
      connecting: false,
      connectionError: cancelled ? undefined : errorText(error),
      connectAttemptId: undefined,
      output: currentPane.output.append(
        `\r\n\u001b[31m${errorMessage}\u001b[0m\r\n${reconnectHint()}\r\n`,
      ),
    }));
    if (!cancelled && findPane(paneId)) {
      onConnectError(errorMessage);
    }
  }

  function startTerminalPane(tabId: string, title: string | undefined, path?: string, command?: string, tmux?: TerminalPane["tmux"]) {
    const tab = tabsRef.current.find((item) => item.id === tabId);
    if (!tab?.connection) return null;

    const connection = tab.connection;
    const pane = {
      ...createTerminalPane(title ?? ".", path),
      shellNumber: title === undefined ? undefined : 0,
      tmux,
      connection,
      connecting: true,
      connectAttemptId: createConnectAttemptId(),
      output: new TerminalOutput("\u001b[36m" + tr("正在连接 {0}...", tab.target) + "\u001b[0m\r\n"),
    };
    setTabs((tabs) => tabs.map((item) => item.id === tabId
      ? { ...item, terminalPanes: numberDefaultTerminals([...item.terminalPanes, pane]), activeTerminalPaneId: pane.id }
      : item));
    async function connectPane() {
      const targetChanged = (latest: ConnectionPayload) =>
        connectionTarget(connection) !== connectionTarget(latest) && (path !== undefined || Boolean(command));
      try {
        const session = await createSshSession(connection, tabId, pane.id, pane.connectAttemptId, (latest) => {
          if (targetChanged(latest)) return tr("连接目标已变更，请在新目标上重新选择目录或命令。") + "\r\n";
          const notice = path === undefined ? tr("连接成功。正在执行命令...") : tr("连接成功。当前目录：{0}", path);
          return `\u001b[32m${notice}\u001b[0m\r\n`;
        });
        if (!session || findPane(pane.id)?.sessionId !== session.sessionId) return;
        const { sessionId, connection: latest } = session;
        if (targetChanged(latest)) {
          updatePane(tabId, pane.id, (p) => ({ ...p, path: undefined, tmux: undefined }));
          return;
        }
        if (path !== undefined) await invoke("ssh_write", { sessionId, data: shellInputForCd(path) });
        if (command && findPane(pane.id)?.sessionId === sessionId) {
          await invoke("ssh_write", { sessionId, data: command });
        }
      } catch (error) {
        reportConnectionFailure(tabId, pane.id, error);
      }
    }
    return { id: pane.id, ready: connectPane() };
  }

  async function openTerminalAtPath(tabId: string, path: string, options?: {
    title?: string; command?: string; onCreated?: (id: string) => void;
  }) {
    const title = options?.title ?? (path === "." ? undefined : path);
    const pane = startTerminalPane(tabId, title, path, options?.command);
    if (!pane) return null;
    options?.onCreated?.(pane.id);
    await pane.ready;
    return findPane(pane.id) ? pane.id : null;
  }

  function openTerminalWithCommand(tabId: string, title: string, command: string) {
    return startTerminalPane(tabId, title, undefined, command)?.id ?? null;
  }

  function openTmux(tabId: string, target: string, session: TmuxSessionInfo, sessions: TmuxSessionInfo[]) {
    const tab = tabsRef.current.find((item) => item.id === tabId);
    if (!tab?.connection || connectionTarget(tab.connection) !== target) return;
    const existing = tmuxTerminals(tabsRef.current, target, sessions).get(session.id);
    if (existing) {
      setActiveTabId(existing.tabId);
      setActiveTerminalPane(existing.tabId, existing.paneId);
      updatePane(existing.tabId, existing.paneId, (pane) => ({ ...pane, focusRequest: (pane.focusRequest ?? 0) + 1 }));
      return existing;
    }
    const pane = startTerminalPane(tabId, `tmux ${session.name}`, undefined, tmuxAttachCommand(session.id), {
      serverPid: session.serverPid, session: session.id,
    });
    if (pane) return { tabId, paneId: pane.id };
  }

  async function createSshSession(
    values: ConnectionPayload,
    tabId: string,
    paneId: string,
    attemptId: string,
    connectionNotice?: (connection: ConnectionPayload) => string,
  ) {
    const existing = connectControllersRef.current.get(paneId);
    const controller = existing ?? new AbortController();
    if (!existing)
      connectControllersRef.current.set(paneId, controller);
    try {
      const size = await waitForTerminalPaneSize(paneId);
      const connection = values.id
        ? await invoke<SavedConnection>("get_saved_connection", { id: values.id })
        : values;
      if (controller.signal.aborted)
        throw new Error("SSH connection was cancelled");
      // The channel belongs to this attempt before Rust starts the shell.
      let liveId: string | undefined;
      let closed = false;
      const readClient = findPane(paneId)?.tmux && tmuxClientReader();
      let notice = connectionNotice?.(connection) ?? "";
      const events = new Channel<TerminalEvent>((event) => {
        const pane = findPane(paneId);
        if (closed || controller.signal.aborted || !pane) return;
        if (liveId ? pane.sessionId !== liveId : pane.connectAttemptId !== attemptId) return;
        if (event.kind === "output") {
          if (pane.tmux && readClient) {
            const clientPid = readClient(event.data);
            if (clientPid !== undefined) {
              const tmux = clientPid ? { ...pane.tmux, clientPid } : undefined;
              updatePane(tabId, paneId, (item) => ({ ...item, tmux }));
            }
          }
          pane.output.append(notice + event.data);
          notice = "";
        } else {
          closed = true;
          if (liveId) handleSessionClosed(tabId, paneId);
        }
      });
      const sessionId = await invoke<string>("ssh_connect", {
        events,
        request: {
          ...connection,
          attemptId,
          cols: size?.cols ?? terminalCols,
          rows: size?.rows ?? terminalRows,
        },
      });
      if (controller.signal.aborted || findPane(paneId)?.connectAttemptId !== attemptId) {
        await invoke("ssh_disconnect", { sessionId });
        throw new Error("SSH connection was cancelled");
      }
      if (closed) {
        handleSessionClosed(tabId, paneId);
        return null;
      }
      liveId = sessionId;
      attachSessionToPane(tabId, paneId, sessionId, connection, notice);
      notice = "";
      return { sessionId, connection };
    } finally {
      if (
        !existing &&
        connectControllersRef.current.get(paneId) === controller
      )
        connectControllersRef.current.delete(paneId);
    }
  }

  async function waitForTerminalPaneSize(paneId: string) {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const size = terminalPaneSizesRef.current.get(paneId);
      if (size) {
        return size;
      }
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    }
    return terminalPaneSizesRef.current.get(paneId) ?? null;
  }

  function reorderTab(tabId: string, targetTabId: string, afterTarget = false) {
    if (tabId === targetTabId) {
      return;
    }
    setTabs((currentTabs) => {
      const withoutDragged = currentTabs.filter((tab) => tab.id !== tabId);
      const dragged = currentTabs.find((tab) => tab.id === tabId);
      if (!dragged) {
        return currentTabs;
      }
      const targetIndex = withoutDragged.findIndex(
        (tab) => tab.id === targetTabId,
      );
      if (targetIndex < 0) {
        return currentTabs;
      }
      const insertIndex = afterTarget ? targetIndex + 1 : targetIndex;
      return [
        ...withoutDragged.slice(0, insertIndex),
        dragged,
        ...withoutDragged.slice(insertIndex),
      ];
    });
  }

  async function installStarSshHelper(connection: ConnectionPayload) {
    const key = JSON.stringify([
      connection.host,
      connection.port,
      connection.username,
    ]);
    const existing = helperInstallsRef.current.get(key);
    if (existing) return existing;
    const install = invoke<InstallHelperResult>("install_star_ssh_helper", {
      request: {
        connection,
      },
    }).finally(() => {
      if (helperInstallsRef.current.get(key) === install)
        helperInstallsRef.current.delete(key);
    });
    helperInstallsRef.current.set(key, install);
    return install;
  }

  function updateHelperSetup(
    tabId: string,
    expected: HelperSetup | undefined,
    helperSetup: HelperSetup,
  ) {
    const tab = tabsRef.current.find((item) => item.id === tabId);
    if (!tab || tab.helperSetup !== expected || !connectedTerminalSessionId(tab.terminalPanes)) return false;
    setTabs((tabs) => tabs.map((item) => item === tab ? { ...item, helperSetup } : item));
    return true;
  }

  async function prepareStarSshHelper(tabId: string) {
    const tab = tabsRef.current.find((item) => item.id === tabId);
    if (!tab?.connection?.installStarSshHelper) return;
    const previous = tab.helperSetup;
    if (previous && previous.status !== "failed" && previous.status !== "stopped") return;

    let stage: HelperSetup = { status: "installing" };
    if (!updateHelperSetup(tabId, previous, stage)) return;
    try {
      await installStarSshHelper(tab.connection);
      const checking: HelperSetup = { status: "checking-directory" };
      if (!updateHelperSetup(tabId, stage, checking)) return;
      stage = checking;
      const info = await invoke<RemoteDataDirInfo>("get_remote_data_dir", {
        request: { connection: tab.connection },
      });
      updateHelperSetup(tabId, stage, info.configured
        ? { status: "ready" }
        : { status: "needs-directory", info });
    } catch (error) {
      if (
        error && typeof error === "object" &&
        "localSchemaVersion" in error && typeof error.localSchemaVersion === "number" &&
        "remoteSchemaVersion" in error && typeof error.remoteSchemaVersion === "number"
      ) {
        updateHelperSetup(tabId, stage, {
          status: "incompatible",
          localSchemaVersion: error.localSchemaVersion,
          remoteSchemaVersion: error.remoteSchemaVersion,
        });
        return;
      }
      updateHelperSetup(tabId, stage, { status: "failed", message: errorText(error) });
    }
  }

  function stopHelperSetup(tabId: string, setup: HelperSetup) {
    if (setup.status === "installing" || setup.status === "checking-directory") {
      updateHelperSetup(tabId, setup, { status: "stopped" });
    }
  }

  function completeHelperSetup(tabId: string, setup: HelperSetup) {
    if (setup.status === "needs-directory") {
      updateHelperSetup(tabId, setup, { status: "ready" });
    }
  }

  function attachSessionToPane(
    tabId: string,
    paneId: string,
    sessionId: string,
    connection: ConnectionPayload,
    notice: string,
  ) {
    updatePane(tabId, paneId, (pane) => ({
      ...pane,
      sessionId,
      connection,
      connecting: false,
      connectionError: undefined,
      connectAttemptId: undefined,
      output: notice ? pane.output.append(notice) : pane.output,
    }));
    const tab = tabsRef.current.find((item) => item.id === tabId);
    if (!tab?.helperSetup) void prepareStarSshHelper(tabId);
  }

  function setActiveTerminalPane(tabId: string, paneId: string) {
    setTabs((currentTabs) =>
      currentTabs.map((tab) =>
        tab.id === tabId ? withTerminalPanes({ ...tab, activeTerminalPaneId: paneId }, tab.terminalPanes) : tab,
      ),
    );
  }

  function reorderTerminalPane(
    tabId: string,
    paneId: string,
    targetPaneId?: string,
    afterTarget = false,
  ) {
    setTabs((currentTabs) =>
      currentTabs.map((tab) => {
        if (
          tab.id !== tabId ||
          !tab.terminalPanes.some((pane) => pane.id === paneId)
        ) {
          return tab;
        }

        const panes = tab.terminalPanes.filter((pane) => pane.id !== paneId);
        const pane = tab.terminalPanes.find((item) => item.id === paneId);
        if (!pane) {
          return tab;
        }
        const targetIndex = targetPaneId
          ? panes.findIndex((item) => item.id === targetPaneId)
          : -1;
        const insertIndex =
          targetIndex >= 0 && afterTarget ? targetIndex + 1 : targetIndex;
        const terminalPanes =
          insertIndex >= 0
            ? [
                ...panes.slice(0, insertIndex),
                pane,
                ...panes.slice(insertIndex),
              ]
            : [...panes, pane];

        return {
          ...tab,
          terminalPanes,
        };
      }),
    );
  }

  async function closeTerminalPane(tabId: string, paneId: string, onClosed?: () => void) {
    const tab = tabsRef.current.find((item) => item.id === tabId);
    const pane = tab?.terminalPanes.find((item) => item.id === paneId);
    if (!tab || !pane || tab.terminalPanes.length <= 1) {
      return;
    }

    abortPaneConnect(paneId);
    terminalPaneSizesRef.current.delete(paneId);

    setTabs((currentTabs) =>
      currentTabs.map((item) => {
        if (item.id !== tabId) {
          return item;
        }

        const index = item.terminalPanes.findIndex(
          (currentPane) => currentPane.id === paneId,
        );
        const terminalPanes = item.terminalPanes.filter(
          (currentPane) => currentPane.id !== paneId,
        );
        return withTerminalPanes({
          ...item,
          activeTerminalPaneId:
            item.activeTerminalPaneId === paneId
              ? (terminalPanes[Math.max(0, index - 1)]?.id ??
                terminalPanes[0].id)
              : item.activeTerminalPaneId,
        }, terminalPanes);
      }),
    );
    onClosed?.();
    await cancelConnectAttempts([pane]);
    if (pane.sessionId) await invoke("ssh_disconnect", { sessionId: pane.sessionId });
  }

  async function reconnectPane(
    paneId: string,
    options: { automatic?: boolean } = {},
  ) {
    const pane = findPane(paneId);
    if (!pane || pane.sessionId || pane.connecting || connectControllersRef.current.has(paneId))
      return;

    // Find the tab containing this pane
    const tab = tabsRef.current.find((t) =>
      t.terminalPanes.some((p) => p.id === paneId),
    );
    if (!tab?.connection) return;

    const pendingTimer = reconnectTimersRef.current.get(paneId);
    if (pendingTimer !== undefined) {
      window.clearTimeout(pendingTimer);
      reconnectTimersRef.current.delete(paneId);
    }
    if (!options.automatic) reconnectAttemptsRef.current.delete(paneId);

    const controller = new AbortController();
    connectControllersRef.current.set(paneId, controller);
    const connectAttemptId = createConnectAttemptId();
    const separator = pane.output.snapshot() ? "\r\n" : "";
    updatePane(tab.id, paneId, (p) => ({
      ...p,
      connecting: true,
      connectionError: undefined,
      sessionId: null,
      connectAttemptId,
      output: p.output.append(separator + "\u001b[36m" + tr("正在重新连接...") + "\u001b[0m\r\n"),
    }));
    try {
      const session = await createSshSession(tab.connection, tab.id, paneId, connectAttemptId,
        (latest) => "\r\n\u001b[32m" + tr("已重新连接 {0}。", connectionTarget(latest)) + "\u001b[0m\r\n");
      if (!session || findPane(paneId)?.sessionId !== session.sessionId) return;
      const { sessionId, connection } = session;
      if (pane.path && connectionTarget(pane.connection ?? tab.connection) === connectionTarget(connection)) {
        await invoke("ssh_write", { sessionId, data: shellInputForCd(pane.path) });
      } else if (pane.path) {
        updatePane(tab.id, paneId, (p) => ({ ...p, path: undefined }));
      }
      reconnectAttemptsRef.current.delete(paneId);
    } catch (error) {
      const cancelled = isSshConnectionCancellation(String(error));
      const errorMessage = cancelled
        ? tr("SSH 连接已取消。")
        : appErrorMessage(error);
      updatePane(tab.id, paneId, (p) => ({
        ...p,
        connecting: false,
        connectionError: cancelled ? undefined : errorText(error),
        connectAttemptId: undefined,
        output: p.output.append(
          `\r\n\u001b[31m${errorMessage}\u001b[0m\r\n${reconnectHint()}\r\n`,
        ),
      }));
      if (
        options.automatic &&
        !cancelled &&
        !controller.signal.aborted &&
        findPane(paneId)
      )
        scheduleReconnect(paneId);
    } finally {
      if (connectControllersRef.current.get(paneId) === controller)
        connectControllersRef.current.delete(paneId);
    }
  }

  async function sendRaw(paneId: string, data: string) {
    const pane = findPane(paneId);
    if (!pane?.sessionId) {
      return;
    }

    await invoke("ssh_write", {
      sessionId: pane.sessionId,
      data,
    });
  }

  async function sendScript(paneId: string, content: string, { sessionId, action }: {
    sessionId: string | null;
    action: "fill" | "execute";
  }) {
    if (!sessionId || findPane(paneId)?.sessionId !== sessionId) return;
    if (action === "fill") {
      if (needsScriptDraft(content)) throw new Error(tr("多行脚本和控制键只能填入本地草稿"));
      await invoke("ssh_write", { sessionId, data: content });
      return;
    }
    const lines = scriptLines(content);
    for (const [index, line] of lines.entries()) {
      if (index) await new Promise<void>((resolve) => window.setTimeout(resolve, 120));
      if (findPane(paneId)?.sessionId !== sessionId) return;
      await invoke("ssh_write", { sessionId, data: scriptInputLine(line) });
    }
  }

  async function sendInterrupt(paneId: string) {
    await sendRaw(paneId, "\u0003");
  }

  async function resizeTerminal(paneId: string, cols: number, rows: number) {
    if (cols > 0 && rows > 0) {
      terminalPaneSizesRef.current.set(paneId, { cols, rows });
    }

    const pane = findPane(paneId);
    if (!pane?.sessionId) {
      return;
    }

    await invoke("ssh_resize", {
      sessionId: pane.sessionId,
      cols,
      rows,
    });
  }

  return {
    activeTab,
    activeTabId,
    closeTabs,
    dirtyEditorTabs,
    closeTerminalPane,
    completeHelperSetup,
    connect,
    copyTab,
    openTerminalAtPath,
    openTerminalWithCommand,
    openTmux,
    persistWorkspace,
    prepareStarSshHelper,
    reconnectPane,
    restoreWorkspace,
    reorderTab,
    resizeTerminal,
    sendInterrupt,
    sendRaw,
    sendScript,
    renameTab,
    reorderTerminalPane,
    setActiveTabId,
    setActiveTerminalPane,
    stopHelperSetup,
    tabs,
  };
}

function scriptInputLine(line: string) {
  switch (line) {
    case "^C": return "\u0003";
    case "^D": return "\u0004";
    case "^Z": return "\u001a";
    default: return `${line}\r`;
  }
}

export type TerminalTabs = ReturnType<typeof useTerminalTabs>;
