import { tr } from "../i18n";
import { useRef, useState, type ReactNode } from "react";
import { Button, Space, Tooltip, Typography } from "antd";
import { ChevronDown, ChevronUp, GripVertical, LockKeyhole, Minus, Plus, RotateCcw } from "lucide-react";
import type { StoreApp } from "../components/app-store/store";
import { useMouseDrag } from "../hooks/useMouseDrag";
import { mouseDropTarget, reorderIds } from "../utils/dragDrop";
import { ScopedModal, useScopedModal } from "../utils/tabScopedModal";
import { appKey, changeMenuDraft, defaultMenu, splitMenu, useMenuPreferences, type MenuDraft, type MenuKey } from "./menuPreferences";
import { menuEntry } from "./menuEntries";
import styles from "./WorkspaceMenu.module.css";

type Props = {
  pinned: MenuKey[];
  serverName?: string;
  catalog: StoreApp[];
  available: StoreApp[];
  pending: boolean;
  appHint: (count: number) => ReactNode;
  save: (keys?: MenuKey[]) => void;
  cancel: () => void;
};

export function WorkspaceMenuEditor({ pinned, serverName, catalog, available, pending, appHint, save, cancel }: Props) {
  const modal = useScopedModal();
  const defaults = useMenuPreferences();
  const server = serverName !== undefined;
  const baseline = server ? defaults : defaultMenu;
  // A reset is a draft until saved. Clear the override instead of copying today's default.
  const [edit, setEdit] = useState<MenuDraft>();
  const draft = edit ? edit.keys ?? baseline : pinned;
  function setDraft(keys?: MenuKey[]) {
    setEdit(changeMenuDraft(edit, pinned, baseline, keys));
  }
  const list = useRef<HTMLDivElement>(null);
  const { more, apps } = splitMenu(draft, available);
  function commit() {
    if (!edit) return cancel();
    if (edit.original === pinned) return save(edit.keys);
    modal.confirm({
      title: tr("其他标签页已修改菜单"),
      content: tr("保存当前顺序会覆盖其他标签页刚刚保存的设置。"),
      okText: tr("覆盖并保存"), cancelText: tr("继续编辑"), onOk: () => save(edit.keys),
    });
  }
  const { drag, start } = useMouseDrag<MenuKey, { key: MenuKey; above: boolean }>((source, target) => {
    const next = reorderIds(draft, source, target.key, target.above);
    if (next) setDraft(next as MenuKey[]);
  });
  function move(index: number, offset: number) {
    if (index + offset < 1 || index + offset >= draft.length) return;
    const next = draft.slice();
    next.splice(index + offset, 0, ...next.splice(index, 1));
    setDraft(next);
  }
  function row(key: MenuKey, index?: number) {
    const { name, Icon, app, page } = menuEntry(key, catalog);
    const unavailable = !page && (!app || !available.includes(app));
    const fixed = key === "workspace";
    const side = drag?.target?.key === key ? drag.target.above ? styles.above : styles.below : "";
    const handle = index !== undefined && (fixed ? <LockKeyhole size={14} className={styles.lock} /> :
      <Tooltip title={tr("拖动排序，也可按 ↑ ↓ 调整位置")} open={drag ? false : undefined}>
        <Button type="text" size="small" className={styles.handle} aria-label={tr("调整 {0} 的位置", name)}
          icon={<GripVertical size={16} />} onMouseDown={event => start(event, key, point => {
            const hit = mouseDropTarget(list.current, "[data-menu-key]", point);
            if (hit) return { key: hit.element.dataset.menuKey as MenuKey, above: hit.above };
          }, list.current ?? undefined)}
          onKeyDown={event => {
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
            event.preventDefault();
            move(index, event.key === "ArrowDown" ? 1 : -1);
          }} />
      </Tooltip>);
    return <div key={key} data-menu-key={index !== undefined && !fixed ? key : undefined}
      className={`${styles.entry} ${drag?.source === key ? styles.dragging : side}`}>
      {handle}
      <Icon size={16} className={key.startsWith("app:") ? styles.appIcon : styles.icon} aria-hidden="true" />
      <div className={styles.name}>{name}
        {unavailable && <span className={styles.unavailable}>{pending ? tr("检查中") : server ? tr("当前连接不可用") : tr("目录中不可用")}</span>}
      </div>
      {fixed ? <span className={styles.fixed}>{tr("固定")}</span> : index === undefined ?
        <Tooltip title={tr("加入常用")}><Button type="text" size="small" icon={<Plus size={15} />} aria-label={tr("将 {0} 加入常用", name)}
          onClick={() => setDraft([...draft, key])} /></Tooltip> : <>
          <div className={styles.moves}>
            <Tooltip title={tr("上移")}><Button type="text" size="small" icon={<ChevronUp size={14} />}
              disabled={index <= 1} aria-label={tr("上移 {0}", name)} onClick={() => move(index, -1)} /></Tooltip>
            <Tooltip title={tr("下移")}><Button type="text" size="small" icon={<ChevronDown size={14} />}
              disabled={index === draft.length - 1} aria-label={tr("下移 {0}", name)} onClick={() => move(index, 1)} /></Tooltip>
          </div>
          <Tooltip title={tr("移到更多")}><Button type="text" size="small" icon={<Minus size={15} />}
            aria-label={tr("将 {0} 移到更多", name)} onClick={() => setDraft(draft.filter(k => k !== key))} /></Tooltip>
        </>}
    </div>;
  }
  const title = server ? <div className={styles.title}>{tr("自定义菜单")}
    <Typography.Text type="secondary" ellipsis={{ tooltip: serverName }}>{serverName}</Typography.Text>
  </div> : tr("编辑默认菜单");
  return <ScopedModal title={title} open centered width={664} classNames={{ body: styles.formBody }}
    onOk={commit} onCancel={cancel}
    footer={(_, { OkBtn, CancelBtn }) => <div className={styles.footer}>
      <Button type="text" icon={<RotateCcw size={15} />} disabled={draft === baseline} onClick={() => setDraft()}>
        {server ? tr("恢复默认") : tr("恢复初始设置")}
      </Button>
      <Space><CancelBtn /><OkBtn /></Space>
    </div>}
    okText={tr("保存")} cancelText={tr("取消")} keyboard={!drag} mask={{ closable: !drag }}>
    <div className={styles.columns}>
      <div>
        <h3>{tr("常用")}<span>{tr("显示在第一层")}</span></h3>
        <div className={styles.list} ref={list}>{draft.map(row)}</div>
        <div className={styles.note}>{!server ? tr("未单独设置的服务器会跟随此菜单。应用入口仅在已安装时显示。") :
          edit && !edit.keys ? tr("保存后，这台服务器将重新跟随默认菜单。") :
          draft === defaults ? tr("正在使用默认菜单。调整顺序或增减入口后，仅对这台服务器生效。") :
          tr("仅对这台服务器生效。拖动可调整顺序，未安装的应用会自动隐藏。")}</div>
      </div>
      <div>
        <h3>{tr("更多")}<span>{tr("点击 ＋ 加入常用")}</span></h3>
        <div className={styles.list}>
          {more.map(key => row(key))}
          <div className={styles.caption}>{server ? tr("已安装应用") : tr("应用入口")}</div>
          {apps.map(app => row(appKey(app.id)))}
          {appHint(apps.length)}
        </div>
      </div>
    </div>
  </ScopedModal>;
}
