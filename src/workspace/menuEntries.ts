import { tr } from "../i18n";
import {
  Activity, Columns2, Container, LayoutDashboard, MonitorCog, Network, Package,
  ShieldCheck, SquarePlay, Store, Workflow,
} from "lucide-react";
import { storeIcon } from "../components/app-store/registry";
import type { StoreApp } from "../components/app-store/store";
import { dockPanelLabels } from "../utils/workspaceTabs";
import type { WorkspaceSidebarView } from "./layout";
import { appKey, type MenuKey } from "./menuPreferences";

export function pageTitle(view: WorkspaceSidebarView) {
  if (view === "workspace") return tr("工作区");
  if (view === "system") return tr("系统");
  return dockPanelLabels[view];
}
const pageIcons = {
  workspace: Columns2, overview: LayoutDashboard, processes: Activity, programs: SquarePlay, "app-store": Store,
  clusters: Workflow, "port-forwards": Network, "site-certs": ShieldCheck, docker: Container, system: MonitorCog,
};

function isPage(key: MenuKey): key is WorkspaceSidebarView {
  return !key.startsWith("app:");
}

export function menuEntry(key: MenuKey, catalog: StoreApp[]) {
  if (isPage(key)) return { name: pageTitle(key), Icon: pageIcons[key], page: key };
  const app = catalog.find(item => appKey(item.id) === key);
  return { name: app?.name ?? key.slice(4), Icon: app ? storeIcon(app) : Package, app };
}
