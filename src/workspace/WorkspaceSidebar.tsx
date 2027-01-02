import { tr } from "../i18n";
import { useState, type ReactNode } from "react";
import { Button, ConfigProvider, Tabs } from "antd";
import { ArrowLeft, ShieldAlert } from "lucide-react";
import { WorkspaceInstalls } from "../components/app-store/WorkspaceInstalls";
import { StoreMenuContext, useWorkspaceStore } from "../components/app-store/storeMenu";
import { pageTitle } from "./menuEntries";
import { WorkspaceMenu } from "./WorkspaceMenu";
import type { PendingAuthenticationAction } from "../hooks/useSshAuthentication";
import { warningButtonTheme } from "../theme/antd";
import { WorkspaceActivity } from "../utils/workspaceActivity";
import {
  dockPanelLabels,
  WORKSPACE_SIDEBAR_SYSTEM_KEYS,
  type DockPanelKey,
  type SidebarSystemKey,
} from "../utils/workspaceTabs";
import type { WorkspaceNavigation, WorkspaceSidebarView } from "./layout";

type Props = {
  menuScope: string;
  serverName: string;
  navigation: WorkspaceNavigation;
  rootActive: boolean;
  storeReady: boolean;
  openNginx: () => void;
  pendingAuthentication?: PendingAuthenticationAction;
  directoryAction?: ReactNode;
  connectionAction: ReactNode;
  editorAction: ReactNode;
  onSelect: (view: WorkspaceSidebarView) => void;
  onSelectSystemPage: (page: SidebarSystemKey) => void;
  renderPanel: (key: DockPanelKey) => ReactNode;
};

export function WorkspaceSidebar({
  menuScope,
  serverName,
  navigation,
  rootActive,
  storeReady,
  openNginx,
  pendingAuthentication,
  directoryAction,
  connectionAction,
  editorAction,
  onSelect,
  onSelectSystemPage,
  renderPanel,
}: Props) {
  const [inspect, setInspect] = useState(false);
  const { view, opened, systemPage } = navigation;
  const returnPage = view === "workspace" ? navigation.previousPage : undefined;
  const store = useWorkspaceStore(view !== "app-store", !rootActive || view === "site-certs" || view === "docker");
  const current = store.state?.apps.find(app => app.id === store.state?.current);
  const pageLabel = view === "app-store" && current ? current.name : pageTitle(view);
  // The menu shares the store's mounted cards, even before the first visit to the store.
  const preview = storeReady && inspect;
  const pages = storeReady && (inspect || store.state) && !opened.includes("app-store")
    ? [...opened, "app-store" as const] : opened;
  const showStore = () => onSelect("app-store");

  return (
    <StoreMenuContext.Provider value={store.bridge}>
      <header className="workspace-sidebar-header">
        <nav className="workspace-sidebar-navigation" aria-label={tr("工作区页面")}>
          <WorkspaceMenu key={menuScope} scope={menuScope} serverName={serverName}
            view={view} systemPage={systemPage} active={rootActive} ready={storeReady}
            store={store.state} inspect={setInspect}
            onPage={page => page === "app-store" ? store.enter(undefined, showStore) : onSelect(page)}
            onSystem={onSelectSystemPage}
            onApp={app => app.id === "nginx" ? openNginx() : store.enter(app.id, showStore)} />
          {directoryAction}
          {returnPage && (
            <Button
              icon={<ArrowLeft size={15} aria-hidden="true" />}
              onClick={() => onSelect(returnPage)}
            >
              {tr("返回")} {returnPage === "app-store" && current ? current.name : dockPanelLabels[returnPage === "system" ? systemPage : returnPage]}
            </Button>
          )}
        </nav>
        {pendingAuthentication && (
          <ConfigProvider theme={warningButtonTheme}>
            <Button
              className="app-warning-button"
              size="small"
              type="primary"
              icon={<ShieldAlert size={15} aria-hidden="true" />}
              aria-haspopup="dialog"
              onClick={pendingAuthentication.reopen}
            >
              {pendingAuthentication.label}
            </Button>
          </ConfigProvider>
        )}
        {connectionAction}
        {editorAction}
      </header>
      <section className="workspace-sidebar-view" aria-label={pageLabel} hidden={view === "workspace"}>
        <div className="workspace-sidebar-body">
          <WorkspaceInstalls>{pages.map((key) => (
            <div key={key} className="workspace-sidebar-page" hidden={view !== key}>
              {key === "system" ? (
                <Tabs
                  className="workspace-sidebar-system"
                  activeKey={systemPage}
                  items={WORKSPACE_SIDEBAR_SYSTEM_KEYS.map((page) => ({
                    key: page,
                    label: dockPanelLabels[page],
                    children: (
                      <WorkspaceActivity active={rootActive && view === key && systemPage === page}>
                        {renderPanel(page)}
                      </WorkspaceActivity>
                    ),
                  }))}
                  onChange={(next) => {
                    const page = WORKSPACE_SIDEBAR_SYSTEM_KEYS.find((key) => key === next);
                    if (page) onSelectSystemPage(page);
                  }}
                />
              ) : (
                <WorkspaceActivity active={rootActive && (view === key || (key === "app-store" && preview))}>{renderPanel(key)}</WorkspaceActivity>
              )}
            </div>
          ))}</WorkspaceInstalls>
        </div>
      </section>
    </StoreMenuContext.Provider>
  );
}
