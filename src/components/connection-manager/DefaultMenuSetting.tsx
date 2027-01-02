import { tr } from "../../i18n";
import { useRef } from "react";
import { App, Button, Switch, Tooltip } from "antd";
import { ChevronDown, ChevronUp, GripVertical, RotateCcw } from "lucide-react";
import { useMouseDrag } from "../../hooks/useMouseDrag";
import { usePanelData } from "../../hooks/usePanelData";
import { mouseDropTarget, reorderIds } from "../../utils/dragDrop";
import { menuEntry } from "../../workspace/menuEntries";
import { appKey, defaultMenu, saveMenu, splitMenu, useMenuPreferences, type MenuKey } from "../../workspace/menuPreferences";
import styles from "../../workspace/WorkspaceMenu.module.css";
import { loadCatalog } from "../app-store/store";
import { ReadStatus } from "../Loading";

const localCatalog = () => loadCatalog(false);

export function DefaultMenuSetting() {
  const { message } = App.useApp();
  const pinned = useMenuPreferences();
  const list = useRef<HTMLDivElement>(null);
  const state = usePanelData("menu", localCatalog);
  const catalog = state.data?.apps ?? [];
  const { more, apps } = splitMenu(pinned, catalog);

  function save(keys?: MenuKey[]) {
    if (!saveMenu(keys)) message.warning(tr("默认菜单已更新，本机存储不可用，重启后将恢复原设置。"));
  }

  function reorder(source: MenuKey, target: MenuKey, above: boolean) {
    const next = reorderIds(pinned, source, target, above);
    if (next) save(next as MenuKey[]);
  }
  const { drag, start } = useMouseDrag<MenuKey, { key: MenuKey; above: boolean }>((source, target) =>
    reorder(source, target.key, target.above));

  function row(key: MenuKey) {
    const { name, Icon, app, page } = menuEntry(key, catalog);
    const index = pinned.indexOf(key);
    const side = drag?.target?.key === key ? drag.target.above ? styles.above : styles.below : "";
    function move(offset: number) {
      const target = pinned[index + offset];
      if (target && target !== "workspace") reorder(key, target, offset < 0);
    }
    return <div key={key} data-menu-key={index > 0 ? key : undefined}
      className={`preference-item preference-menu-item ${drag?.source === key ? styles.dragging : side}`}>
      <Icon size={17} aria-hidden="true" />
      <span className="preference-copy">
        <span className="preference-name">{name}</span>
        {!page && !app && <span className="preference-description">{state.loading ? tr("检查中") : tr("目录中不可用")}</span>}
      </span>
      {key === "workspace" && <span className="preference-description">{tr("固定")}</span>}
      {index > 0 && <span className="preference-menu-order">
        <Tooltip title={tr("上移")}><Button type="text" size="small" icon={<ChevronUp size={14} />}
          disabled={index === 1} aria-label={tr("上移 {0}", name)} onClick={() => move(-1)} /></Tooltip>
        <Tooltip title={tr("下移")}><Button type="text" size="small" icon={<ChevronDown size={14} />}
          disabled={index === pinned.length - 1} aria-label={tr("下移 {0}", name)} onClick={() => move(1)} /></Tooltip>
        <Tooltip title={tr("拖动排序，也可按 ↑ ↓ 调整位置")} open={drag ? false : undefined}>
          <Button type="text" size="small" className="preference-menu-drag" aria-label={tr("调整 {0} 的位置", name)}
            icon={<GripVertical size={15} />} onMouseDown={event => start(event, key, point => {
              const hit = mouseDropTarget(list.current, "[data-menu-key]", point);
              if (hit) return { key: hit.element.dataset.menuKey as MenuKey, above: hit.above };
            }, list.current?.closest<HTMLElement>(".preferences-body") ?? undefined)}
            onKeyDown={event => {
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
              event.preventDefault();
              move(event.key === "ArrowDown" ? 1 : -1);
            }} />
        </Tooltip>
      </span>}
      <Switch aria-label={name} checked={index >= 0} disabled={key === "workspace"}
        onChange={checked => save(checked ? [...pinned, key] : pinned.filter(item => item !== key))} />
    </div>;
  }

  return <>
    <section className="preference-group">
      <h2 className="preference-menu-title">{tr("默认菜单")}
        <Button type="text" size="small" icon={<RotateCcw size={14} />} disabled={pinned === defaultMenu}
          onClick={() => save()}>{tr("恢复初始设置")}</Button>
      </h2>
      <div className="preference-list" ref={list}>
        {/* Keep pinned entries editable even if the signed catalog is temporarily unavailable. */}
        {[...pinned, ...more].map(row)}
      </div>
      <p className="preference-hint">{tr("关闭的入口仍可在「更多」中使用。已自定义菜单的服务器不受影响。")}</p>
    </section>
    <section className="preference-group">
      <h2 className="preference-menu-title">{tr("应用入口")}<ReadStatus state={state} label={tr("正在读取应用目录")} /></h2>
      {apps.length > 0 ? <div className="preference-list">{apps.map(app => row(appKey(app.id)))}</div> :
        state.loaded && <p className="preference-hint">{catalog.some(app => app.id !== "docker") ? tr("应用均已加入常用") : tr("暂无可用应用")}</p>}
      {apps.length > 0 && <p className="preference-hint">{tr("未单独设置的服务器会跟随此菜单。应用入口仅在已安装时显示。")}</p>}
    </section>
  </>;
}
