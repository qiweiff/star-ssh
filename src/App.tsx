import { useMemo, useRef, useState, type MouseEvent } from "react";
import { App as AntApp, Button, ConfigProvider, Modal, Tabs, Tooltip, type TabsProps } from "antd";
import { Star } from "lucide-react";
import zhCN from "antd/locale/zh_CN";
import { CommandPalette } from "./components/CommandPalette";
import { ConnectionManagerPage } from "./components/ConnectionManagerPage";
import { AppUpdateDialog } from "./components/AppUpdateDialog";
import { GeneratedTitleTooltip } from "./components/GeneratedTitleTooltip";
import { PanelLoading } from "./components/PanelData";
import type { PreferencesPanelProps } from "./components/connection-manager/PreferencesPanel";
import { KeyboardInteractiveModal } from "./components/KeyboardInteractiveModal";
import { TextContextMenu } from "./components/TextContextMenu";
import { WindowFrame } from "./components/WindowFrame";
import { useConnectionManager } from "./hooks/useConnectionManager";
import { useAppPreferences } from "./hooks/useAppPreferences";
import { useAppUpdate } from "./hooks/useAppUpdate";
import { useFileTransfers } from "./hooks/useFileTransfers";
import { useSshAuthentication } from "./hooks/useSshAuthentication";
import { useTerminalTabs } from "./hooks/useTerminalTabs";
import { useWindowControls } from "./hooks/useWindowControls";
import { useWorkspaceLayout } from "./hooks/useWorkspaceLayout";
import { useWorkspaceReconnect } from "./hooks/useWorkspaceReconnect";
import { copyTextToClipboard } from "./utils/clipboard";
import { isTabDockPanelKey } from "./utils/workspaceTabs";
import { defaultLayout, placePanel, selectWorkspaceSystemPage } from "./workspace/layout";
import { SshWorkspace } from "./workspace/SshWorkspace";
import { dragClassName, handleTabsHorizontalWheel, measureRootTabs, useTabDrag } from "./workspace/tabDrag";
import { useTabMenus } from "./workspace/useTabMenus";
import { useWorkbenchTheme } from "./theme/appearance";
import { antTheme } from "./theme/antd";
import "antd/dist/reset.css";
import "./App.css";

function Desktop() {
  const preferences = useAppPreferences();
  return preferences
    ? <DesktopWorkspace preferences={preferences} />
    : <main className="app-shell"><PanelLoading label="正在加载偏好设置" /></main>;
}

function DesktopWorkspace({ preferences }: { preferences: PreferencesPanelProps }) {
  const { message } = AntApp.useApp();
  const [modal, modalContextHolder] = Modal.useModal();
  const [configurationSelected, setConfigurationSelected] = useState(false);
  const showConfiguration = () => setConfigurationSelected(true);
  const leaveConfiguration = () => setConfigurationSelected(false);
  const terminalTabs = useTerminalTabs({
    modal,
    onConnectStarted: leaveConfiguration,
    onConnectSuccess: () => {
      message.success("SSH 连接成功");
    },
    onConnectError: (error) => {
      message.error(error);
    },
  });
  const configurationActive = configurationSelected || terminalTabs.tabs.length === 0;
  const reconnect = useWorkspaceReconnect(configurationActive ? undefined : terminalTabs.activeTab, terminalTabs.reconnectPane);
  const authentication = useSshAuthentication(terminalTabs.tabs);
  const connections = useConnectionManager(terminalTabs, configurationActive, showConfiguration, preferences);
  const workspace = useWorkspaceLayout(preferences.values.restoreWorkspaceOnStartup);
  const activeTabId = useRef(terminalTabs.activeTabId);
  activeTabId.current = terminalTabs.activeTabId;
  const transfers = useFileTransfers(activeTabId);
  const menus = useTabMenus();
  function persistWorkspace() {
    terminalTabs.persistWorkspace();
    workspace.persistWorkspaceLayout();
  }
  const frame = useWindowControls(modal, persistWorkspace);
  const transferring = Object.values(transfers.transferTasksByTabId).some((tasks) =>
    tasks.some((task) => task.status === "running" || task.status === "queued"),
  );
  const updater = useAppUpdate(preferences.values.autoDownloadUpdates, transferring, persistWorkspace);
  const { drag, start } = useTabDrag((id: string, target: { key: string; after: boolean }) =>
    terminalTabs.reorderTab(id, target.key, target.after),
  );

  function closeTerminalTabs(tabIds: string[]) {
    if (tabIds.length)
      void terminalTabs
        .closeTabs(tabIds, (closed) => {
          workspace.removeLayouts(closed);
          transfers.removeTabTransfers(closed);
        })
        .catch((error) => message.error(String(error)));
  }

  function handleRootTabsContextMenu(event: MouseEvent<HTMLElement>) {
    const target = event.target;
    if (!(target instanceof Element)) {
      return;
    }
    const tabNode = target.closest<HTMLElement>(".ant-tabs-tab");
    if (!tabNode || !event.currentTarget.contains(tabNode)) {
      return;
    }
    const label = tabNode.querySelector<HTMLElement>("[data-root-tab-id]");
    const tabId = label?.dataset.rootTabId;
    if (!tabId) {
      return;
    }
    const tabIndex = terminalTabs.tabs.findIndex((item) => item.id === tabId);
    const tab = terminalTabs.tabs[tabIndex];
    if (!tab) {
      return;
    }

    const host = tab.connection?.host?.trim();
    const tabsToRight = terminalTabs.tabs
      .slice(tabIndex + 1)
      .map((item) => item.id);
    const otherTabs = terminalTabs.tabs
      .filter((item) => item.id !== tab.id)
      .map((item) => item.id);
    const menuPosition = { x: event.clientX, y: event.clientY };

    menus.openTabContextMenu(event, {
      items: [
        { key: "close", label: "关闭" },
        { key: "rename", label: "重命名" },
        { key: "copy", label: "复制" },
        { key: "copy-ip", label: "复制IP", disabled: !host },
        {
          key: "close-right",
          label: "关闭右边",
          disabled: tabsToRight.length === 0,
        },
        {
          key: "close-other",
          label: "关闭其他",
          disabled: otherTabs.length === 0,
        },
      ],
      onClick: ({ key }) => {
        if (key === "close") {
          closeTerminalTabs([tab.id]);
          return;
        }
        if (key === "rename") {
          menus.rename(tab.title, menuPosition, (name) => terminalTabs.renameTab(tab.id, name));
          return;
        }
        if (key === "copy") {
          leaveConfiguration();
          terminalTabs.copyTab(tab.id);
          return;
        }
        if (key === "copy-ip") {
          if (host) {
            void copyTextToClipboard(host)
              .then(() => message.success("IP 已复制"))
              .catch(() => message.error("复制失败"));
          }
          return;
        }
        if (key === "close-right") {
          closeTerminalTabs(tabsToRight);
          return;
        }
        if (key === "close-other") {
          closeTerminalTabs(otherTabs);
        }
      },
    });
  }

  const rootItems: NonNullable<TabsProps["items"]> = terminalTabs.tabs.map((tab) => ({
    key: tab.id,
    forceRender: true,
    label: (
      <span
        className={dragClassName(
          drag?.source === tab.id,
          drag?.target?.key === tab.id ? drag.target : undefined,
        )}
        data-root-tab-id={tab.id}
        onMouseDown={(event) => {
          const bar = event.currentTarget.closest<HTMLElement>(".ant-tabs-nav");
          if (bar && event.button === 0) start(event, tab.id, measureRootTabs(bar, tab.id));
        }}
      >
        {tab.title}
      </span>
    ),
    children: (
      <SshWorkspace
        tab={tab}
        rootActive={!configurationActive && terminalTabs.activeTabId === tab.id}
        terminals={terminalTabs}
        onReconnect={tab.id === terminalTabs.activeTabId ? reconnect : undefined}
        pendingAuthentication={authentication.pendingForTab(tab)}
        layout={workspace.layouts[tab.id] ?? defaultLayout}
        updateLayout={workspace.updateLayout}
        filePanelWidth={workspace.filePanelWidth}
        setFilePanelWidth={workspace.setFilePanelWidth}
        menus={menus}
        transfers={transfers}
        markDirtyEditor={updater.markDirtyEditor}
        connections={connections}
      />
    ),
  }));
  return (
    <main className="app-shell">
      <WindowFrame {...frame} />
      <CommandPalette
        openConnectionManager={connections.openConnectionManager}
        openSyncSettings={connections.openSyncSettings}
        openScriptManager={connections.openScriptManager}
        openPreferences={() => {
          connections.pageProps.onSectionChange("preferences");
          showConfiguration();
        }}
        reconnect={reconnect}
        openWorkspacePanel={(key) => {
          const tab = terminalTabs.activeTab;
          if (tab?.target) {
            leaveConfiguration();
            workspace.updateLayout(tab.id, (state) => {
              if (!isTabDockPanelKey(key)) return selectWorkspaceSystemPage(state, key);
              return placePanel(
                state,
                tab.id,
                tab.terminalPanes.map((pane) => pane.id),
                { kind: "dock", id: key },
                "left",
              );
            });
          }
        }}
      />
      {menus.overlays}
      {modalContextHolder}
      <AppUpdateDialog updater={updater} />
      {authentication.dialog && <KeyboardInteractiveModal key={authentication.dialog.request.requestId} {...authentication.dialog} />}
      <div
        className={configurationActive ? "terminal-tabs-shell is-configuration-active" : "terminal-tabs-shell"}
        onContextMenuCapture={handleRootTabsContextMenu}
        onMouseDownCapture={(event) => {
          if (
            event.button === 2 &&
            event.target instanceof Element &&
            event.target.closest(".ant-tabs-tab")?.querySelector("[data-root-tab-id]")
          )
            event.preventDefault();
        }}
      >
        <Tabs
          className="workspace-tab-group terminal-tabs"
          type="editable-card"
          activeKey={terminalTabs.activeTabId}
          onChange={terminalTabs.setActiveTabId}
          onTabClick={leaveConfiguration}
          onWheelCapture={handleTabsHorizontalWheel}
          tabBarExtraContent={{
            left: (
              <Tooltip title="配置中心" placement="bottom" trigger={["hover", "focus"]}>
                <Button
                  className="connection-icon"
                  aria-label="配置中心"
                  aria-pressed={configurationActive}
                  onClick={showConfiguration}
                  type="text"
                  icon={<Star size={16} aria-hidden="true" />}
                >
                  StarSSH
                </Button>
              </Tooltip>
            ),
          }}
          onEdit={(key, action) => {
            if (action === "add") connections.openNewConnectionPage();
            else if (typeof key === "string") closeTerminalTabs([key]);
          }}
          items={rootItems}
        />
        <div className="configuration-content" hidden={!configurationActive}>
          <ConnectionManagerPage {...connections.pageProps} updater={updater} />
        </div>
      </div>
    </main>
  );
}

function App() {
  const activeTheme = useWorkbenchTheme();
  const config = useMemo(() => antTheme(activeTheme), [activeTheme]);
  return (
    <ConfigProvider locale={zhCN} theme={config} tooltip={{ trigger: ["hover", "focus"] }} wave={{ disabled: true }}>
      <AntApp>
        <GeneratedTitleTooltip />
        <TextContextMenu />
        <Desktop />
      </AntApp>
    </ConfigProvider>
  );
}

export default App;
