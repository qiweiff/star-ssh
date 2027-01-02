import { tr } from "../i18n";
import { useEffect, useRef, useState } from "react";
import { App, Dropdown } from "antd";
import {
  runTextMenuAction,
  textMenuTarget,
  type TextMenuAction,
  type TextMenuTarget,
} from "../utils/textContextMenu";

const labels = { get cut() { return tr("剪切"); }, get copy() { return tr("复制"); }, get paste() { return tr("粘贴"); }, get selectAll() { return tr("全选"); } };

export function TextContextMenu() {
  const { message } = App.useApp();
  const anchor = useRef<HTMLSpanElement>(null);
  const [menu, setMenu] = useState<{ target: TextMenuTarget; x: number; y: number } | null>(null);

  useEffect(() => {
    function open(event: MouseEvent) {
      const target = textMenuTarget(event);
      if (!target) return;
      event.preventDefault();
      event.stopPropagation();
      setMenu({ target, x: event.clientX, y: event.clientY });
    }
    function dismiss(event: KeyboardEvent) {
      if (event.key !== "Escape" || !anchor.current) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setMenu(null);
    }
    const close = () => setMenu(null);
    document.addEventListener("contextmenu", open, true);
    window.addEventListener("keydown", dismiss, true);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("contextmenu", open, true);
      window.removeEventListener("keydown", dismiss, true);
      window.removeEventListener("blur", close);
    };
  }, []);

  if (!menu) return null;
  const { target } = menu;
  function item(action: TextMenuAction, disabled = false) {
    return {
      key: action,
      label: labels[action],
      disabled,
      onClick: () => {
        setMenu(null);
        void runTextMenuAction(action, target).catch(() => message.error(tr("{0}失败", labels[action])));
      },
    };
  }
  const items = [item("copy", !target.text)];
  if (target.field) {
    if (!target.field.element.readOnly) {
      items.unshift(item("cut", !target.text));
      items.push(item("paste"));
    }
    items.push(item("selectAll", !target.field.value));
  }

  return (
    <Dropdown
      key={`${menu.x},${menu.y}`}
      open
      trigger={["contextMenu"]}
      placement="bottomLeft"
      styles={{ root: { minWidth: 96, zIndex: 2200 } }}
      classNames={{ root: "text-context-menu" }}
      menu={{ items, onMouseDown: (event) => event.preventDefault() }}
      onOpenChange={(open) => { if (!open) setMenu(null); }}
    >
      <span ref={anchor} className="context-menu-anchor" style={{ left: menu.x, top: menu.y }} />
    </Dropdown>
  );
}
