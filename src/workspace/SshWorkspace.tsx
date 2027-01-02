import { appErrorMessage } from "../utils/errors";
import { tr } from "../i18n";
import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent } from "react";
import { LoadingIcon } from "../components/Loading";
import { Button, Dropdown, Tabs, Tooltip } from "antd";
import { Info, Plus, RotateCw } from "lucide-react";
import type { NginxRequest, StoreProxy, WorkspaceAppId } from "../components/app-store/store";
import { FileWorkspaceTabs } from "../components/FileWorkspaceTabs";
import { connectionTarget } from "../utils/terminalSessions";
import { retainScriptDrafts } from "../utils/scriptLibrary";
import { WorkspaceFileEditor } from "../components/WorkspaceFileEditor";
import { PanelDataError, PanelEmpty, PanelLoading } from "../components/PanelData";
import { TerminalPanel } from "../components/TerminalPanel";
import {
  WorkspaceHelperIncompatibleModal,
  WorkspaceHelperStatus,
  WorkspaceHelperWaiting,
} from "../components/WorkspaceHelperStatus";
import type { useConnectionManager } from "../hooks/useConnectionManager";
import type { useFileTransfers } from "../hooks/useFileTransfers";
import type { PendingAuthenticationAction } from "../hooks/useSshAuthentication";
import type { TerminalTabs } from "../hooks/useTerminalTabs";
import type { UpdateLayout } from "../hooks/useWorkspaceLayout";
import type { FileTransferTask, FileTransferTaskDraft, TerminalTab } from "../types";
import { WorkspaceContainerProvider } from "../utils/tabScopedModal";
import { isWorkspacePanelActive, WorkspaceActivity } from "../utils/workspaceActivity";
import { workspaceReadiness } from "../utils/workspaceReadiness";
import {
  clampWorkspaceFilePanelWidth,
  dockPanelLabels,
  isWorkspaceAddKey,
  WORKSPACE_RESIZER_WIDTH,
  workspaceAddMenuItems,
  workspaceSplitWidths,
  workspaceTabMinWidth,
  type DockPanelKey,
  type DockSide,
} from "../utils/workspaceTabs";
import {
  activePanelKey,
  expandedFileSide,
  hideScriptLibrary,
  orderKey,
  panelKey,
  panelsOnSide,
  selectWorkspaceSystemPage,
  selectWorkspaceView,
  showScriptLibrary,
  showWorkspaceEditor,
  type WorkspaceLayout,
  type WorkspacePanel,
} from "./layout";
import { dragClassName, handleTabsHorizontalWheel, measureWorkspaceTabs, useTabDrag } from "./tabDrag";
import { terminalPaneTitle } from "./terminalStorage";
import type { TabMenus } from "./useTabMenus";
import { useWorkspacePanels } from "./useWorkspacePanels";
import { useWorkspaceSize } from "./useWorkspaceSize";
import { WorkspaceDockPanel } from "./WorkspaceDockPanel";
import { serverMenuScope } from "./menuPreferences";
import { useRemoteDataDirPrompt } from "./RemoteDataDirBanner";
import { WorkspaceSidebar } from "./WorkspaceSidebar";
import { EditorDivider } from "./EditorDivider";
import { WorkspaceEditorControls, type EditorSummary } from "./WorkspaceEditorControls";

type Props = {
  tab: TerminalTab;
  rootActive: boolean;
  terminals: TerminalTabs;
  onReconnect?: () => void;
  pendingAuthentication?: PendingAuthenticationAction;
  layout: WorkspaceLayout;
  updateLayout: UpdateLayout;
  filePanelWidth: number;
  setFilePanelWidth: (width: number) => void;
  transfers: ReturnType<typeof useFileTransfers>;
  markDirtyEditor: () => () => void;
  connections: Pick<
    ReturnType<typeof useConnectionManager>,
    "scriptLibrary" | "openScriptManager" | "editWorkspaceConnection" | "reopenConnectionForm" | "openStoreSync"
  >;
  menus: TabMenus;
};

// The strip scrolls natively. Its available width changes when the toolbar or overflow menu appears.
function revealActiveTab(label: HTMLSpanElement | null) {
  const tab = label?.closest(".ant-tabs-tab");
  const strip = tab?.closest(".ant-tabs-nav-wrap");
  if (!tab || !strip) return;
  const observer = new ResizeObserver(() => tab.scrollIntoView({ block: "nearest", inline: "nearest" }));
  observer.observe(strip);
  return () => observer.disconnect();
}

function workspaceMessage(label: string, state: "loading" | "empty", inline: boolean) {
  if (!inline) return state === "loading" ? <PanelLoading label={label} /> : <PanelEmpty>{label}</PanelEmpty>;
  return (
    <div className="workspace-inline-notice" role="status">
      {state === "loading" ? <LoadingIcon /> : <Info size={15} aria-hidden="true" />}
      {label}
    </div>
  );
}

export function SshWorkspace({
  tab,
  rootActive,
  terminals,
  onReconnect,
  pendingAuthentication,
  layout,
  updateLayout,
  filePanelWidth,
  setFilePanelWidth,
  transfers,
  markDirtyEditor,
  connections,
  menus,
}: Props) {
  const panels = useWorkspacePanels(tab, terminals, layout, updateLayout);
  // A terminal can move between columns without ending its SSH session.
  const [scriptDrafts, setScriptDrafts] = useState<Map<string, string>>(() => new Map());
  useLayoutEffect(() => {
    setScriptDrafts((drafts) => retainScriptDrafts(drafts, tab.terminalPanes));
  }, [tab.terminalPanes]);
  const [editor, setEditor] = useState<EditorSummary>({ count: 0, dirty: false });
  const { dirtyEditorTabs } = terminals;
  const registerDraft = useCallback(() => {
    dirtyEditorTabs.add(tab.id);
    const clear = markDirtyEditor();
    return () => {
      dirtyEditorTabs.delete(tab.id);
      clear();
    };
  }, [dirtyEditorTabs, markDirtyEditor, tab.id]);
  const beforeMaximize = useRef<"expanded" | "split">("split");
  const [terminalTools, setTerminalTools] = useState<HTMLDivElement | null>(null);
  const editorChanged = useCallback((summary: EditorSummary) => {
    setEditor(summary);
    if (!summary.count) {
      updateLayout(tab.id, (state) => state.navigation.editor
        ? { ...state, navigation: { ...state.navigation, editor: undefined } }
        : state);
    }
  }, [tab.id, updateLayout]);
  const [nginxRequest, setNginxRequest] = useState<NginxRequest>();
  const transferActions = {
    onCreateTransferTasks: (tasks: FileTransferTaskDraft[]) => transfers.createTransferTasksForTab(tab.id, tasks),
    onUpdateTransferTask: (id: string, patch: Partial<FileTransferTask>) => transfers.updateTransferTaskForTab(tab.id, id, patch),
  };
  const size = useWorkspaceSize(filePanelWidth, setFilePanelWidth, layout.fullscreen, (fullscreen) =>
    panels.update((state) => state.fullscreen === fullscreen ? state : { ...state, fullscreen }),
  );
  const { drag, start } = useTabDrag(panels.drop);
  const splitVisible = layout.navigation.view === "workspace";
  const modalLayer = useRef<HTMLDivElement>(null);
  const getModalLayer = useCallback(() => modalLayer.current, []);

  const paneIds = tab.terminalPanes.map((pane) => pane.id);
  const panes = new Map(tab.terminalPanes.map((pane) => [pane.id, pane]));
  const sides = {
    left: panelsOnSide(layout, paneIds, "left"),
    right: panelsOnSide(layout, paneIds, "right"),
  };
  const active = {
    left: activePanelKey(layout, "left", sides.left, tab.id, tab.activeTerminalPaneId, paneIds),
    right: activePanelKey(layout, "right", sides.right, tab.id, tab.activeTerminalPaneId, paneIds),
  };
  const min = {
    left: workspaceTabMinWidth(active.left, tab.id),
    right: workspaceTabMinWidth(active.right, tab.id),
  };
  const fileSide = expandedFileSide(layout);
  const expanded = Boolean(layout.expandedFile);
  // Opening a file, jumping from the terminal and closing file exchange all
  // leave expanded mode. Restore its width only on that transition.
  const expandedSide = useRef<DockSide | undefined>(undefined);
  useLayoutEffect(() => {
    if (!expanded && expandedSide.current) size.expand(false, expandedSide.current, min.left, min.right);
    expandedSide.current = expanded ? fileSide : undefined;
  }, [expanded, fileSide, size.expand, min.left, min.right]);
  const width = clampWorkspaceFilePanelWidth(
    filePanelWidth,
    size.workspaceWidth,
    fileSide,
    min.left,
    min.right,
  );
  const fullscreen = size.fullscreen;
  const editorSide = layout.fileSide === "left" ? "right" : "left";
  const mode = editor.count ? layout.navigation.editor : undefined;
  const editorVisible = Boolean(mode) && fullscreen !== layout.fileSide;
  const editorSplit = editorVisible && mode === "split";
  const hiddenByEditor = (side: DockSide) =>
    mode === "focus" || (side === editorSide && mode === "expanded");
  const split = workspaceSplitWidths(fileSide, expanded, min.left, min.right);
  const leftWidth = fileSide === "left" ? width : (size.workspaceWidth ?? 0) - width - WORKSPACE_RESIZER_WIDTH;
  const dividerPercent = fullscreen === "right" ? 0 : fullscreen === "left" ? 100 :
    size.workspaceWidth ? Math.min(100, Math.max(0, Math.round(leftWidth / size.workspaceWidth * 100))) : 50;
  const panelActive = (side: DockSide, key: string) =>
    isWorkspacePanelActive({
      rootActive: rootActive && splitVisible && !hiddenByEditor(side),
      side,
      key,
      activeKey: active[side],
      fullscreenSide: fullscreen,
      expandedKey: layout.expandedFile,
      expandedSide: fileSide,
    });

  const { ssh, helper } = workspaceReadiness(tab);
  const setup = helper.status === "setup" ? helper.setup : undefined;
  const serverName = tab.connection?.name || tab.title;
  const directory = useRemoteDataDirPrompt(ssh.status === "ready" && setup?.status === "needs-directory" ? {
    connection: ssh.connection,
    serverName,
    info: setup.info,
    onConfigured: () => terminals.completeHelperSetup(tab.id, setup),
  } : undefined);
  const helperStatus =
    ssh.status === "ready" && setup && setup.status !== "needs-directory" ? (
      <WorkspaceHelperStatus
        setup={setup}
        onStop={() => terminals.stopHelperSetup(tab.id, setup)}
        onRetry={() => void terminals.prepareStarSshHelper(tab.id)}
      />
    ) : undefined;
  const visibleTerminals = (["right", "left"] as const).flatMap((side) => {
    const id = active[side];
    return id && panes.has(id) && panelActive(side, id) ? [id] : [];
  });
  const { scriptPaneId } = layout.navigation;
  const scriptTargetVisible = scriptPaneId && visibleTerminals.includes(scriptPaneId);
  useLayoutEffect(() => {
    if (scriptPaneId && !scriptTargetVisible) panels.update((state) => hideScriptLibrary(state, scriptPaneId));
  }, [scriptPaneId, scriptTargetVisible, panels.update]);

  const helperStatusPane = visibleTerminals.includes(tab.activeTerminalPaneId)
    ? tab.activeTerminalPaneId
    : visibleTerminals[0];
  function sshNoticeContent(inline = false) {
    switch (ssh.status) {
      case "connecting":
        return workspaceMessage(tr("正在连接 SSH"), "loading", inline);
      case "failed":
        return (
          <PanelDataError
            title={tr("SSH 连接失败")}
            error={appErrorMessage(ssh.message)}
            loaded={false}
            onRetry={onReconnect}
          />
        );
      case "disconnected":
        return workspaceMessage(tr("SSH 未连接"), "empty", inline);
      case "ready":
        return undefined;
    }
  }
  const sshNotice = sshNoticeContent();
  function helperNoticeContent(inline: boolean) {
    if (ssh.status !== "ready") return sshNoticeContent(inline);
    switch (helper.status) {
      case "disabled":
        return workspaceMessage(tr("请在连接设置的「高级功能」中开启「传输 star-ssh-helper」并重新连接。"), "empty", inline);
      case "pending":
        return workspaceMessage(tr("正在准备 star-ssh-helper"), "loading", inline);
      case "setup":
        if (inline && directory.banner) return undefined;
        return (
          <WorkspaceHelperWaiting setup={helper.setup} inline={inline}>
            {!helperStatusPane && helperStatus}
          </WorkspaceHelperWaiting>
        );
      case "ready":
        return undefined;
    }
  }

  function openStoreWorkspace(app: WorkspaceAppId, install: boolean, proxy?: StoreProxy) {
    if (app === "nginx") setNginxRequest({ install, proxy });
    panels.update((state) => selectWorkspaceView(state, app === "nginx" ? "site-certs" : app));
  }

  function renderDockPanel(id: DockPanelKey) {
    return (
      <WorkspaceDockPanel
        key={tab.target}
        panel={id}
        nginxRequest={nginxRequest}
        onNginxRequestHandled={() => setNginxRequest(undefined)}
        useSyncServer={connections.openStoreSync}
        openStoreWorkspace={openStoreWorkspace}
        ssh={ssh}
        sshNotice={sshNotice}
        helperReady={helper.status === "ready"}
        helperNotice={helperNoticeContent(id === "app-store")}
        openFile={(file, afterSave) => panels.openFile(file, { afterSave })}
        openPath={panels.openPath}
        openCommand={panels.openCommand}
        openTmux={panels.openTmux}
        terminalTabs={terminals.tabs}
        sendActive={(data) => terminals.sendRaw(tab.activeTerminalPaneId, data)}
        editConnection={connections.editWorkspaceConnection}
      />
    );
  }

  function content(panel: WorkspacePanel, side: DockSide, key: string) {
    switch (panel.kind) {
      case "dock":
        return renderDockPanel(panel.id);
      case "terminal": {
        const pane = panes.get(panel.id)!;
        return (
          <TerminalPanel
            connected={Boolean(pane.sessionId)}
            toolsHost={editorSplit && side === editorSide && active[side] === pane.id ? terminalTools : null}
            scripts={{
              open: scriptPaneId === pane.id && panelActive(side, key),
              state: connections.scriptLibrary,
              serverName,
              terminalName: title(panel),
              sessionId: pane.sessionId,
              draft: pane.sessionId ? scriptDrafts.get(pane.sessionId) : undefined,
              onDraftChange: (text) => {
                const id = pane.sessionId;
                if (!id) return;
                setScriptDrafts((current) => {
                  const next = new Map(current);
                  if (text === undefined) next.delete(id);
                  else next.set(id, text);
                  return next;
                });
              },
              onOpenChange: (open) => {
                if (open) terminals.setActiveTerminalPane(tab.id, pane.id);
                panels.update((state) => open ? showScriptLibrary(state, pane.id) : hideScriptLibrary(state, pane.id));
              },
              onManage: connections.openScriptManager,
              onSend: (content, action) => terminals.sendScript(pane.id, content, { sessionId: pane.sessionId, action }),
            }}
            onOpenLocation={pane.connection && connectionTarget(pane.connection) === tab.target
              ? panels.openLocation : undefined}
            focusRequest={pane.focusRequest}
            output={pane.output}
            helperStatus={helperStatusPane === pane.id ? helperStatus : undefined}
            onSend={(data) => terminals.sendRaw(pane.id, data)}
            onInterrupt={() => terminals.sendInterrupt(pane.id)}
            onActivate={() => void terminals.reconnectPane(pane.id)}
            onTerminalFocus={() => {
              // Both sides may be visible. The command palette follows the focused terminal.
              if (panelActive(side, key) && tab.activeTerminalPaneId !== pane.id) {
                terminals.setActiveTerminalPane(tab.id, pane.id);
              }
            }}
            onResize={(cols, rows) => terminals.resizeTerminal(pane.id, cols, rows)}
          />
        );
      }
      case "files":
        return (
          <FileWorkspaceTabs
            connected={ssh.status === "ready"}
            connection={tab.connection}
            connectionNotice={sshNotice}
            openPathRequest={panels.pathRequests[key]}
            onOpenPathRequestHandled={(id) => panels.clearPathRequest(key, id)}
            fileManagerSnapshot={layout.snapshots[key]}
            onFileManagerSnapshotChange={(snapshot) =>
              panels.update((state) => ({ ...state, snapshots: { ...state.snapshots, [key]: snapshot } }))
            }
            persistConnectionPath={panel.id === undefined}
            expanded={layout.expandedFile === key}
            onExpandedChange={(expand) => {
              if (expand) size.expand(
                true,
                side,
                side === "left" ? workspaceTabMinWidth(key, tab.id) : min.left,
                side === "right" ? workspaceTabMinWidth(key, tab.id) : min.right,
              );
              panels.update((state) => ({ ...state, expandedFile: expand ? key : undefined }));
            }}
            {...transferActions}
            transferTasks={transfers.transferTasksByTabId[tab.id] ?? []}
            onClearFinishedTransferTasks={() => transfers.clearFinishedTransferTasks(tab.id)}
            onRemoveTransferTask={(id) => transfers.removeTransferTask(tab.id, id)}
            onCancelTransferTask={(id) => void transfers.cancelTransferTask(tab.id, id)}
            onOpenTerminal={panels.openTerminal}
            onOpenFile={(file) => panels.openFile(file)}
          />
        );
    }
  }

  function title(panel: WorkspacePanel) {
    const custom = layout.titles[orderKey(panel)];
    if (custom !== undefined) return custom;
    if (panel.kind === "dock") return dockPanelLabels[panel.id];
    if (panel.kind === "files") return tr("文件");
    const pane = panes.get(panel.id)!;
    return pane.path && pane.path !== "." ? pane.path : terminalPaneTitle(pane);
  }

  function tabUnderPointer(
    event: MouseEvent<HTMLElement>,
  ): { side: DockSide; panel: WorkspacePanel } | undefined {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const label = target.closest(".ant-tabs-tab")?.querySelector<HTMLElement>("[data-workspace-tab-key]");
    const side = label?.dataset.workspaceTabSide;
    if (!label || label.dataset.workspaceTabId !== tab.id || (side !== "left" && side !== "right")) return;
    const panel = sides[side].find((item) => orderKey(item) === label.dataset.workspaceTabKey);
    return panel && { side, panel };
  }

  const connectionAction = onReconnect ? (
    <Tooltip title={tr("重新建立 SSH 连接")} placement="bottomRight">
      <Button size="small" type="primary" icon={<RotateCw size={14} aria-hidden="true" />} onClick={onReconnect}>
        {tr("重新连接")}
      </Button>
    </Tooltip>
  ) : !tab.connection && tab.target ? (
    <Button size="small" type="primary" onClick={() => connections.reopenConnectionForm(tab.target)}>
      {tr("重新填写连接")}
    </Button>
  ) : undefined;

  function renderSide(side: DockSide) {
    const left = side === "left";
    const belowEditor = side === editorSide && editorSplit;
    const items = sides[side].map((panel) => {
      const key = panelKey(panel, tab.id, side);
      const order = orderKey(panel);
      const attributes =
        panel.kind === "files"
          ? { "data-file-tab-id": tab.id, "data-file-panel-id": panel.id ?? "", "data-file-tab-side": side }
          : panel.kind === "terminal"
            ? {
                "data-terminal-tab-id": tab.id,
                "data-terminal-pane-id": panel.id,
                "data-terminal-side": side,
              }
            : { "data-dock-tab-id": tab.id, "data-dock-tab-key": panel.id, "data-dock-side": side };
      return {
        key,
        closable: panels.closable(panel),
        forceRender: true,
        label: (
          <span
            ref={panelActive(side, key) ? revealActiveTab : undefined}
            className={dragClassName(
              !!drag && orderKey(drag.source) === order,
              drag?.target?.targetKey === order ? drag.target : undefined,
            )}
            {...attributes}
            data-workspace-tab-id={tab.id}
            data-workspace-tab-side={side}
            data-workspace-tab-key={order}
          >
            {title(panel)}
          </span>
        ),
        children: (
          <WorkspaceActivity active={panelActive(side, key)}>{content(panel, side, key)}</WorkspaceActivity>
        ),
      };
    });
    return (
      <Tabs
        className={`workspace-tab-group ${left ? "file-workspace-tabs" : "workspace-tabs"}${belowEditor ? " below-editor" : ""}`}
        inert={hiddenByEditor(side) || Boolean(fullscreen && fullscreen !== side)}
        type="editable-card"
        hideAdd
        activeKey={active[side]}
        items={items}
        onWheelCapture={handleTabsHorizontalWheel}
        data-workspace-drop-tab-id={tab.id}
        data-workspace-drop-side={side}
        onChange={(key) => panels.activate(side, key)}
        onEdit={(key, action) => {
          if (action !== "remove") return;
          const panel = sides[side].find((item) => panelKey(item, tab.id, side) === key);
          if (panel) panels.close(panel);
        }}
        onMouseDownCapture={(event) => {
          if (!(event.target instanceof Element) || event.target.closest(".ant-tabs-tab-remove")) return;
          const entry = tabUnderPointer(event);
          if (!entry || !size.element.current) return;
          // Focusing a clipped tab can scroll the strip between press and release,
          // so the click or context menu would target its neighbour.
          if (event.button === 0 || event.button === 2) event.preventDefault();
          if (event.button === 0)
            start(event, entry.panel, measureWorkspaceTabs(size.element.current, orderKey(entry.panel)));
        }}
        tabBarExtraContent={{
          right: (
            <>
              {belowEditor && <div className="workspace-terminal-tools" ref={setTerminalTools} />}
              <Dropdown
                trigger={["click"]}
                menu={{
                  items: workspaceAddMenuItems(side),
                  onClick: ({ key }) => {
                    if (isWorkspaceAddKey(key)) panels.openItem(side, key);
                  },
                }}
              >
                <Button
                  className={left ? "file-workspace-add-tab" : "workspace-add-tab"}
                  size="small"
                  type="text"
                  icon={<Plus size={15} />}
                  aria-label={left ? tr("打开左侧标签页") : tr("打开右侧标签页")}
                />
              </Dropdown>
            </>
          ),
        }}
      />
    );
  }

  const classes = [
    "ssh-workspace-split",
    size.resizing && "is-resizing",
    fullscreen && `is-workspace-fullscreen-${fullscreen}`,
    editorVisible && `has-editor-${editorSide}`,
    editorSplit && "has-editor-split",
    mode === "focus" && "is-editor-focus",
  ];
  const restoreLabel = fullscreen === "right" ? tr("向右拖动以恢复左侧面板")
    : fullscreen === "left" ? tr("向左拖动以恢复右侧面板") : undefined;
  return (
    <div
      className="ssh-workspace"
      data-ssh-workspace-tab-id={tab.id}
      onContextMenuCapture={(event) => {
        const entry = tabUnderPointer(event);
        if (entry)
          panels.openContextMenu(
            event,
            menus,
            entry.side,
            sides[entry.side],
            orderKey(entry.panel),
            title(entry.panel),
          );
      }}
    >
      <WorkspaceContainerProvider value={getModalLayer}>
        {setup?.status === "incompatible" && (
          <WorkspaceHelperIncompatibleModal setup={setup} active={rootActive} />
        )}
        <WorkspaceSidebar
          menuScope={serverMenuScope(tab)}
          serverName={serverName}
          directoryAction={directory.action}
          navigation={layout.navigation}
          rootActive={rootActive}
          storeReady={helper.status === "ready"}
          openNginx={() => openStoreWorkspace("nginx", false)}
          pendingAuthentication={pendingAuthentication}
          connectionAction={connectionAction}
          editorAction={
            <WorkspaceEditorControls
              summary={editor}
              layout={layout}
              update={panels.update}
              fileLabel={active[layout.fileSide]?.startsWith("files") ? tr("文件") : layout.fileSide === "left" ? tr("左栏") : tr("右栏")}
              lowerLabel={panes.has(active[editorSide] ?? "") ? tr("终端") : editorVisible ? tr("下栏") : editorSide === "left" ? tr("左栏") : tr("右栏")}
            />
          }
          onSelect={(view) => panels.update((state) => selectWorkspaceView(state, view))}
          onSelectSystemPage={(page) => panels.update((state) => selectWorkspaceSystemPage(state, page))}
          renderPanel={renderDockPanel}
        />
        {directory.banner}
        <div
          ref={size.element}
          className={classes.filter(Boolean).join(" ")}
          inert={!splitVisible}
          style={
            {
              "--file-panel-width": `${width}px`,
              "--workspace-split-left": split.left,
              "--workspace-split-right": split.right,
              "--workspace-resizer-width": `${WORKSPACE_RESIZER_WIDTH}px`,
            } as CSSProperties
          }
        >
          {renderSide("left")}
          <Tooltip title={restoreLabel} placement="right">
            <div
              className="workspace-resizer"
              role="separator"
              tabIndex={0}
              aria-label={restoreLabel ?? tr("调整左右面板宽度")}
              aria-orientation="vertical"
              aria-valuenow={dividerPercent}
              onPointerDown={(event) => size.startResize(event, fileSide, min.left, min.right)}
              onKeyDown={(event) => size.resizeWithKeyboard(event, fileSide, min.left, min.right)}
            />
          </Tooltip>
          {renderSide("right")}
          <WorkspaceFileEditor
            active={rootActive && splitVisible && editorVisible}
            visible={editorVisible}
            maximized={mode === "focus"}
            onMaximize={() => {
              if (mode !== "focus") beforeMaximize.current = mode ?? "split";
              panels.update((state) => showWorkspaceEditor(state, mode === "focus" ? beforeMaximize.current : "focus"));
            }}
            onSummaryChange={editorChanged}
            markDirtyEditor={registerDraft}
            connected={ssh.status === "ready"}
            connection={tab.connection}
            editorOpenRequest={panels.editorRequest}
            onEditorOpenRequestHandled={panels.clearEditorRequest}
            onOpenFolder={panels.revealFolder}
          />
          <EditorDivider visible={editorSplit} />
        </div>
      </WorkspaceContainerProvider>
      <div className="workspace-modal-layer" ref={modalLayer} />
    </div>
  );
}
