import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { Button, ConfigProvider, Dropdown, Tabs } from "antd";
import { WorkspaceInstalls } from "../components/app-store/WorkspaceInstalls";
import { Activity, ArrowLeft, ChevronDown, ChevronUp, Columns2, Container, LayoutDashboard, MonitorCog, Network, SquarePlay, ShieldAlert, ShieldCheck, Store, Workflow } from "lucide-react";
import type { PendingAuthenticationAction } from "../hooks/useSshAuthentication";
import { warningButtonTheme } from "../theme/antd";
import { WorkspaceActivity } from "../utils/workspaceActivity";
import {
  dockPanelLabels,
  WORKSPACE_SIDEBAR_SYSTEM_KEYS,
  WORKSPACE_SIDEBAR_TOOL_KEYS,
  type DockPanelKey,
  type SidebarSystemKey,
} from "../utils/workspaceTabs";
import type { WorkspaceNavigation, WorkspaceSidebarView } from "./layout";

const sidebarViews = ["workspace", ...WORKSPACE_SIDEBAR_TOOL_KEYS, "system"] as const;
const sidebarLabels = { workspace: "工作区", system: "系统", ...dockPanelLabels };
const sidebarIcons = {
  workspace: Columns2,
  overview: LayoutDashboard,
  processes: Activity,
  programs: SquarePlay,
  "app-store": Store,
  clusters: Workflow,
  "port-forwards": Network,
  "site-certs": ShieldCheck,
  docker: Container,
  system: MonitorCog,
};

type Props = {
  navigation: WorkspaceNavigation;
  rootActive: boolean;
  pendingAuthentication?: PendingAuthenticationAction;
  connectionAction: ReactNode;
  editorAction: ReactNode;
  onSelect: (view: WorkspaceSidebarView) => void;
  onSelectSystemPage: (page: SidebarSystemKey) => void;
  renderPanel: (key: DockPanelKey) => ReactNode;
};

export function WorkspaceSidebar({
  navigation,
  rootActive,
  pendingAuthentication,
  connectionAction,
  editorAction,
  onSelect,
  onSelectSystemPage,
  renderPanel,
}: Props) {
  const [menuOpen, setMenuOpen] = useState(false);
  const hoverTimer = useRef<number>(undefined);
  const { view, opened, systemPage } = navigation;
  const returnPage = view === "workspace" ? navigation.previousPage : undefined;
  const pageLabel = sidebarLabels[view];
  const menuExpanded = rootActive && menuOpen;
  const MenuChevron = menuExpanded ? ChevronUp : ChevronDown;

  useEffect(() => {
    if (!rootActive) setMenuOpen(false);
    return () => window.clearTimeout(hoverTimer.current);
  }, [rootActive]);

  function setMenuVisibility(open: boolean, delayMs = 0) {
    window.clearTimeout(hoverTimer.current);
    if (delayMs) {
      hoverTimer.current = window.setTimeout(() => setMenuOpen(open), delayMs);
    } else {
      setMenuOpen(open);
    }
  }

  // Pointer events from the portaled menu also reach its heading.
  function hoverMenu(event: PointerEvent, open: boolean) {
    if (event.pointerType !== "touch") setMenuVisibility(open, open ? 150 : 100);
  }

  function selectView(next: WorkspaceSidebarView) {
    setMenuVisibility(false);
    onSelect(next);
  }

  return (
    <>
      <header className="workspace-sidebar-header">
        <nav className="workspace-sidebar-navigation" aria-label="工作区页面">
          <h2 onPointerEnter={(event) => hoverMenu(event, true)} onPointerLeave={(event) => hoverMenu(event, false)}>
            <Dropdown
              trigger={["click"]}
              placement="bottomLeft"
              open={menuExpanded}
              onOpenChange={(open) => setMenuVisibility(open)}
              getPopupContainer={(trigger) => trigger.closest<HTMLElement>(".ssh-workspace") ?? document.body}
              styles={{ root: { minWidth: 152, zIndex: 40 } }}
              menu={{
                selectable: true,
                selectedKeys: [view],
                items: sidebarViews.map((key) => {
                  const Icon = sidebarIcons[key];
                  return {
                    key,
                    label: sidebarLabels[key],
                    icon: <Icon size={16} aria-hidden="true" />,
                    onClick: () => selectView(key),
                  };
                }),
              }}
            >
              <Button
                className="workspace-sidebar-trigger"
                icon={<MenuChevron size={16} aria-hidden="true" />}
                iconPlacement="end"
                aria-label={`${pageLabel}，切换工作区页面`}
                aria-haspopup="menu"
                aria-expanded={menuExpanded}
                onClickCapture={(event) => {
                  // A click following hover should keep the menu open.
                  if (menuExpanded) {
                    window.clearTimeout(hoverTimer.current);
                    event.stopPropagation();
                  }
                }}
              >
                {pageLabel}
              </Button>
            </Dropdown>
          </h2>
          {returnPage && (
            <Button
              icon={<ArrowLeft size={15} aria-hidden="true" />}
              onClick={() => selectView(returnPage)}
            >
              返回 {dockPanelLabels[returnPage === "system" ? systemPage : returnPage]}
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
          <WorkspaceInstalls>{opened.map((key) => (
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
                <WorkspaceActivity active={rootActive && view === key}>{renderPanel(key)}</WorkspaceActivity>
              )}
            </div>
          ))}</WorkspaceInstalls>
        </div>
      </section>
    </>
  );
}
