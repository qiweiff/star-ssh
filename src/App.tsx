import { localizeMessage, onLocaleChange, tr, useLanguage } from "./i18n";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { App as AntApp, ConfigProvider, Modal, Tabs, Tooltip, type TabsProps } from "antd";
import zhCN from "antd/locale/zh_CN";
import enUS from "antd/locale/en_US";
import ruRU from "antd/locale/ru_RU";
import jaJP from "antd/locale/ja_JP";
import { CommandPalette } from "./components/CommandPalette";
import { ConnectionManagerPage, type ConnectionManagerSection } from "./components/ConnectionManagerPage";
import { KeyLibraryProvider } from "./components/ssh-keys/KeyLibraryContext";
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
import { defaultLayout, placePanel, selectWorkspaceSystemPage, showScriptLibrary } from "./workspace/layout";
import { SshWorkspace } from "./workspace/SshWorkspace";
import { dragClassName, handleTabsHorizontalWheel, measureRootTabs, useTabDrag } from "./workspace/tabDrag";
import { useTabMenus } from "./workspace/useTabMenus";
import { useWorkbenchTheme } from "./theme/appearance";
import { antTheme } from "./theme/antd";
import "antd/dist/reset.css";
import "./App.css";

const CONFIGURATION_TAB = "configuration";
const ROOT_TAB_SELECTOR = ".terminal-tabs > .ant-tabs-nav .ant-tabs-tab";

// The root strip scrolls natively. rc-tabs resets scrollLeft on keyboard focus.
function revealTerminalTab(target: HTMLElement | null) {
  const tab = target?.closest<HTMLElement>(ROOT_TAB_SELECTOR);
  if (tab?.querySelector("[data-root-tab-id]")) {
    tab.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

function handleRootTabMouseDown(event: MouseEvent<HTMLElement>) {
  if (!(event.target instanceof Element) || event.target.closest(".ant-tabs-tab-remove")) return;
  const tab = event.target.closest<HTMLElement>(ROOT_TAB_SELECTOR);
  const strip = tab?.closest<HTMLElement>(".ant-tabs-nav-wrap");
  if (!tab || !strip) return;

  // Prevent middle-click autoscroll and keep the tab under the pointer until click or drop.
  event.preventDefault();
  if (event.button === 0) {
    const left = strip.scrollLeft;
    tab.querySelector<HTMLElement>('[role="tab"]')?.focus({ preventScroll: true });
    strip.scrollLeft = left;
  }
}

function Desktop() {
  const preferences = useAppPreferences();
  return preferences
    ? <DesktopWorkspace preferences={preferences} />
    : <main className="app-shell"><PanelLoading label={tr("正在加载偏好设置")} /></main>;
}

function DesktopWorkspace({ preferences }: { preferences: PreferencesPanelProps }) {
  const { message } = AntApp.useApp();
  // Ant Design snapshots toast strings. Clear old notices before showing any
  // feedback about saving the new preference, without remounting SSH tabs.
  useEffect(() => onLocaleChange(() => message.destroy()), [message]);
  const [modal, modalContextHolder] = Modal.useModal();
  const [configurationSelected, setConfigurationSelected] = useState(false);
  const showConfiguration = () => setConfigurationSelected(true);
  const leaveConfiguration = () => setConfigurationSelected(false);
  const terminalTabs = useTerminalTabs({
    modal,
    onConnectStarted: leaveConfiguration,
    onConnectSuccess: () => {
      message.success(tr("SSH 连接成功"));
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
  function openKeyLibrary() {
    connections.pageProps.onSectionChange("keys");
    showConfiguration();
  }
  function openServerKeys(tabId: string) {
    workspace.updateLayout(tabId, (state) => selectWorkspaceSystemPage(state, "ssh-management"));
    terminalTabs.setActiveTabId(tabId);
    leaveConfiguration();
  }
  function persistWorkspace() {
    terminalTabs.persistWorkspace();
    workspace.persistWorkspaceLayout();
  }
  const frame = useWindowControls(modal, persistWorkspace, terminalTabs.dirtyEditorTabs);
  const transferring = Object.values(transfers.transferTasksByTabId).some((tasks) =>
    tasks.some((task) => task.status === "running" || task.status === "queued"),
  );
  const updater = useAppUpdate(preferences.values, transferring, persistWorkspace);
  const handoff = useRef<(event: { action: string; section?: ConnectionManagerSection; version?: string }) => void>(() => {});
  handoff.current = ({ action, section, version }) => {
    if (action === "desktop.open" && section) {
      connections.pageProps.onSectionChange(section);
      showConfiguration();
    } else if (action === "desktop.exit") {
      frame.onClose();
    } else if (action === "desktop.install" && version && !updater.requestInstall(version)) {
      message.info(tr("更新任务正在进行，请稍后在「关于」中确认安装。"));
    }
  };
  useEffect(() => {
    const listeners = [
      listen<Parameters<typeof handoff.current>[0]>("management-desktop", ({ payload }) => handoff.current(payload)),
      listen<string>("management-changed", ({ payload }) => {
        if (!payload.startsWith("desktop.") && !document.hidden) {
          message.info({ key: "management-result", content: tr("AI 请求已处理。可查看操作记录，或刷新对应面板核实结果。") });
        }
      }),
    ];
    return () => { for (const pending of listeners) void pending.then(stop => stop()).catch(() => {}); };
  }, [message]);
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
        .catch((error) => message.error(localizeMessage(String(error))));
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
        { key: "close", label: tr("关闭") },
        { key: "rename", label: tr("重命名") },
        { key: "copy", label: tr("复制") },
        { key: "copy-ip", label: tr("复制IP"), disabled: !host },
        {
          key: "close-right",
          label: tr("关闭右边"),
          disabled: tabsToRight.length === 0,
        },
        {
          key: "close-other",
          label: tr("关闭其他"),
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
              .then(() => message.success(tr("IP 已复制")))
              .catch(() => message.error(tr("复制失败")));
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
        ref={!configurationActive && tab.id === terminalTabs.activeTabId ? revealTerminalTab : undefined}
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
        openKeyLibrary={openKeyLibrary}
        openSyncSettings={connections.openSyncSettings}
        openScriptManager={connections.openScriptManager}
        openScriptLibrary={terminalTabs.activeTab ? () => {
          const tab = terminalTabs.activeTab;
          if (!tab) return;
          leaveConfiguration();
          workspace.updateLayout(tab.id, (state) => showScriptLibrary(state, tab.activeTerminalPaneId));
        } : undefined}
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
              const paneIds = tab.terminalPanes.map((pane) => pane.id);
              return placePanel(state, tab.id, paneIds, { kind: "dock", id: key }, "left");
            });
          }
        }}
      />
      {menus.overlays}
      {modalContextHolder}
      <AppUpdateDialog updater={updater} />
      {authentication.dialog && <KeyboardInteractiveModal key={authentication.dialog.request.requestId} {...authentication.dialog} />}
      <KeyLibraryProvider tabs={terminalTabs.tabs} openLibrary={openKeyLibrary} openServer={openServerKeys}>
        <Tabs
          className="workspace-tab-group terminal-tabs"
          type="editable-card"
          activeKey={configurationActive ? CONFIGURATION_TAB : terminalTabs.activeTabId}
          onChange={(key) => {
            if (key === CONFIGURATION_TAB) {
              showConfiguration();
            } else {
              leaveConfiguration();
              terminalTabs.setActiveTabId(key);
            }
          }}
          onWheelCapture={handleTabsHorizontalWheel}
          onFocus={(event) => {
            if (event.target.matches('[role="tab"]')) revealTerminalTab(event.target);
          }}
          onKeyDown={(event) => {
            if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && event.target instanceof Element
              && event.target.closest(ROOT_TAB_SELECTOR)) {
              event.preventDefault();
            }
          }}
          onContextMenuCapture={handleRootTabsContextMenu}
          onMouseDownCapture={handleRootTabMouseDown}
          onEdit={(key, action) => {
            if (action === "add") connections.openNewConnectionPage();
            else if (typeof key === "string" && key !== CONFIGURATION_TAB) closeTerminalTabs([key]);
          }}
          items={[
            {
              key: CONFIGURATION_TAB,
              closable: false,
              forceRender: true,
              label: (
                <Tooltip
                  title={updater.newVersion ? tr("发现新版本 v{0}，在「关于」中查看", updater.newVersion) : tr("配置中心")}
                  placement="bottom"
                >
                  <span className="configuration-tab">
                    StarSSH
                    {updater.newVersion && (
                      <span className="configuration-update-dot" role="img" aria-label={tr("有新版本 v{0}", updater.newVersion)} />
                    )}
                  </span>
                </Tooltip>
              ),
              children: <ConnectionManagerPage {...connections.pageProps} updater={updater} />,
            },
            ...rootItems,
          ]}
        />
      </KeyLibraryProvider>
    </main>
  );
}

const antdLocales = { "zh-CN": zhCN, en: enUS, ru: ruRU, ja: jaJP };

function App() {
  const { locale } = useLanguage();
  useEffect(() => { document.documentElement.lang = locale; }, [locale]);
  const activeTheme = useWorkbenchTheme();
  const config = useMemo(() => antTheme(activeTheme), [activeTheme]);
  return (
    <ConfigProvider locale={antdLocales[locale]} theme={config} tooltip={{ trigger: ["hover", "focus"] }} wave={{ disabled: true }}>
      <AntApp>
        <GeneratedTitleTooltip />
        <TextContextMenu />
        <Desktop />
      </AntApp>
    </ConfigProvider>
  );
}

export default App;
