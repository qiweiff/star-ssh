import { tr } from "../i18n";
import { useEffect, useRef, useState, type PointerEvent } from "react";
import { App, Button, Dropdown, Tooltip, type MenuProps } from "antd";
import {
  Braces, Check, ChevronDown, ChevronUp, Clock3, Ellipsis, FileText, KeyRound, Pin, Server, SlidersHorizontal,
} from "lucide-react";
import { LoadingIcon } from "../components/Loading";
import { canOpenShortcut, type StoreMenuState } from "../components/app-store/storeMenu";
import type { StoreApp } from "../components/app-store/store";
import { dockPanelLabels, WORKSPACE_SIDEBAR_SYSTEM_KEYS, type SidebarSystemKey } from "../utils/workspaceTabs";
import type { WorkspaceSidebarView } from "./layout";
import { appKey, saveMenu, splitMenu, useMenuPreferences, type MenuKey } from "./menuPreferences";
import { menuEntry, pageTitle } from "./menuEntries";
import { WorkspaceMenuEditor } from "./WorkspaceMenuEditor";
import styles from "./WorkspaceMenu.module.css";

const systemIcons = { "ssh-management": KeyRound, "server-settings": Server, cron: Clock3, hosts: FileText, environment: Braces };
type Items = Required<MenuProps>["items"];
const placements: MenuProps["builtinPlacements"] = {
  rightTop: { points: ["cl", "cr"], offset: [8, 0], targetOffset: [0, 48], overflow: { adjustX: true, shiftY: true } },
};
const container = (trigger: HTMLElement) => trigger.closest<HTMLElement>(".ssh-workspace") ?? document.body;
// Ant caches hidden dropdowns. Keep each flyout inside its parent during the exit animation.
const submenuContainer = (trigger: HTMLElement) =>
  trigger.closest<HTMLElement>(`.${styles.popup}, .${styles.flyout}`) ?? container(trigger);
type Props = {
  scope: string;
  serverName: string;
  view: WorkspaceSidebarView;
  systemPage: SidebarSystemKey;
  active: boolean;
  ready: boolean;
  store?: StoreMenuState;
  inspect: (needed: boolean) => void;
  onPage: (page: WorkspaceSidebarView) => void;
  onSystem: (page: SidebarSystemKey) => void;
  onApp: (app: StoreApp) => void;
};

export function WorkspaceMenu({ scope, serverName, view, systemPage, active, ready, store, inspect, onPage, onSystem, onApp }: Props) {
  const { message } = App.useApp();
  const pinned = useMenuPreferences(scope);
  const [editing, setEditing] = useState(false);
  const [open, setOpen] = useState(false);
  const [groups, setGroups] = useState<string[]>([]);
  const heading = useRef<HTMLHeadingElement>(null);
  const hoverTimer = useRef<number>(undefined);
  const expanded = active && open && !editing;
  const Chevron = expanded ? ChevronUp : ChevronDown;
  const wantsApps = active && ready && (editing || (expanded && (groups.includes("more") || pinned.some(k => k.startsWith("app:")))));
  useEffect(() => { inspect(wantsApps); }, [inspect, wantsApps]);

  useEffect(() => {
    if (!active) {
      setOpen(false);
      setGroups([]);
    }
    return () => window.clearTimeout(hoverTimer.current);
  }, [active]);

  function visibility(next: boolean, delay = 0) {
    window.clearTimeout(hoverTimer.current);
    if (delay) {
      hoverTimer.current = window.setTimeout(() => visibility(next), delay);
      return;
    }
    setOpen(next);
    if (!next) setGroups([]);
  }

  useEffect(() => {
    if (!expanded) return;
    // Hover leaves focus in xterm, which consumes Escape before Dropdown can handle it.
    const workspace = heading.current?.closest<HTMLElement>(".ssh-workspace");
    function dismiss(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      if (!(event.target instanceof Element && event.target.closest(".terminal-output"))) return;
      event.preventDefault();
      event.stopPropagation();
      visibility(false);
    }
    workspace?.addEventListener("keydown", dismiss, true);
    return () => workspace?.removeEventListener("keydown", dismiss, true);
  }, [expanded]);

  function hover(event: PointerEvent, next: boolean) {
    if (event.pointerType !== "touch") visibility(next, next ? 150 : 180);
  }
  function save(keys?: MenuKey[]) {
    if (!saveMenu(keys, scope)) message.warning(tr("菜单已更新，本机存储不可用，重启后将恢复原设置。"));
    else if (scope.startsWith("tab:")) message.info(tr("没有可用的连接配置，菜单调整仅在当前标签页临时生效。"));
    setEditing(false);
    visibility(false);
  }

  const catalog = ready && store ? store.apps : [];
  const installed = catalog.filter(app => store?.states[app.id]?.manageable);
  const { primary, apps, more } = splitMenu(pinned, installed);
  const currentApp = view === "app-store" ? catalog.find(a => a.id === store?.current) : undefined;
  const selected = currentApp ? appKey(currentApp.id) : view;
  const label = currentApp?.name ?? pageTitle(view);
  const pending = ready && (!store || store.pending || catalog.some(app => !store.states[app.id]?.label));
  const error = store?.failed || catalog.some(app => store?.states[app.id]?.failed);
  function appHint(count: number) {
    const text = !ready ? tr("连接和助手就绪后显示应用") : pending ? tr("正在读取应用状态") : error ? tr("部分状态读取失败，请在商店刷新") :
      count ? undefined : installed.some(a => a.id !== "docker") ? tr("应用均已加入常用") : tr("暂无可管理的应用");
    return text && <span className={styles.hint}>{pending && <LoadingIcon />}{text}</span>;
  }

  function item(key: MenuKey, extra = false): Items[number] {
    const { name, Icon, app, page } = menuEntry(key, catalog);
    const disabled = !!app && store?.current !== app.id && !canOpenShortcut(store, app.id);
    const select = () => {
      if (page) onPage(page);
      else if (app) onApp(app);
    };
    const icon = <Icon className={key.startsWith("app:") ? styles.appIcon : undefined} size={16} aria-hidden="true" />;
    const mark = selected === key && <Check size={15} aria-hidden="true" />;
    const pin = extra && <Tooltip title={tr("加入常用")}>
      <Button size="small" type="text" aria-label={tr("将 {0} 加入常用", name)} className={styles.pin} icon={<Pin size={14} />}
        onKeyDown={event => event.stopPropagation()} onClick={event => { event.stopPropagation(); save([...pinned, key]); }} />
    </Tooltip>;
    const content = <span className={styles.row}><span className={styles.name}>{name}</span>{mark}{pin}</span>;
    if (key !== "system") {
      const link = { key, icon, "aria-label": name, label: content, disabled, onClick: select };
      return link;
    }
    return {
      key, icon, label: content, popupClassName: styles.flyout,
      onTitleClick: () => setGroups(extra ? ["more", key] : [key]),
      children: WORKSPACE_SIDEBAR_SYSTEM_KEYS.map(page => {
        const SystemIcon = systemIcons[page];
        return { key: page, label: dockPanelLabels[page], icon: <SystemIcon size={16} aria-hidden="true" />,
          onClick: () => onSystem(page) };
      }),
    };
  }

  const children: Items = [];
  if (more.length) children.push({ type: "group", label: tr("其他功能"), children: more.map(key => item(key, true)) }, { type: "divider" });
  const links: Items = apps.map(app => item(appKey(app.id), true));
  const hint = appHint(apps.length);
  if (hint) links.push({ key: "notice", disabled: true, label: hint });
  children.push({ type: "group", label: tr("已安装应用"), children: links });
  const items: Items = [
    ...primary.map(key => item(key)),
    { type: "divider" },
    { key: "more", icon: <Ellipsis size={16} aria-hidden="true" />, label: tr("更多"), children,
      popupClassName: styles.flyout, onTitleClick: () => setGroups(["more"]) },
    { type: "divider" },
    { key: "edit", label: tr("自定义菜单"), icon: <SlidersHorizontal size={16} aria-hidden="true" />,
      onClick: () => { visibility(false); setEditing(true); } },
  ];
  return <>
    <h2 ref={heading} onPointerEnter={event => hover(event, true)} onPointerLeave={event => hover(event, false)}>
      <Dropdown trigger={["click"]} placement="bottomLeft" open={expanded} onOpenChange={value => visibility(value)}
        getPopupContainer={container} destroyOnHidden
        classNames={{ root: styles.popup }} styles={{ root: { minWidth: 192, zIndex: 40 } }}
        menu={{ items, selectable: true, selectedKeys: [view === "system" ? systemPage : selected],
          builtinPlacements: placements, getPopupContainer: submenuContainer,
          openKeys: groups, onOpenChange: setGroups, subMenuOpenDelay: 0.16, subMenuCloseDelay: 0.22 }}>
        <Button className="workspace-sidebar-trigger" icon={<Chevron size={16} aria-hidden="true" />} iconPlacement="end"
          aria-label={tr("{0}，切换工作区页面", label)} aria-haspopup="menu" aria-expanded={expanded}
          onClickCapture={event => {
            if (expanded) {
              window.clearTimeout(hoverTimer.current);
              event.stopPropagation();
            }
          }}>
          {label}
        </Button>
      </Dropdown>
    </h2>
    {editing && <WorkspaceMenuEditor pinned={pinned} serverName={serverName} catalog={catalog} available={installed}
      pending={pending} appHint={appHint} save={save} cancel={() => setEditing(false)} />}
  </>;
}
