import { tr } from "../i18n";
import type { MenuProps } from "antd";

type FileMenuActions = {
  onCreateFile?: () => void;
  onCreateFolder?: () => void;
  onOpen?: () => void;
  onOpenTerminal?: () => void;
  onDownload: () => void;
  onCut?: () => void;
  onCopy?: () => void;
  onPaste?: () => void;
  canPaste?: boolean;
  onCopyPath: () => void;
  onCopyName: () => void;
  onProperties?: () => void;
  onChmod?: () => void;
  onRename?: () => void;
  onDelete: () => void;
};

type MenuItems = NonNullable<MenuProps["items"]>;

function item(key: string, label: string, onClick?: () => void, options?: { disabled?: boolean; danger?: boolean }) {
  return onClick ? { key, label, onClick, ...options } : null;
}

export function remoteFileMenuItems(actions: FileMenuActions, selectionCount?: number): MenuItems {
  const groups: MenuItems[] = [
    [selectionCount ? { key: "selectedCount", label: tr("已选择 {0} 项", selectionCount), disabled: true } : null],
    [
      item("createFile", tr("新建文件"), actions.onCreateFile),
      item("createFolder", tr("新建文件夹"), actions.onCreateFolder),
    ],
    [
      item("open", tr("打开"), actions.onOpen),
      item("openTerminal", tr("打开终端"), actions.onOpenTerminal),
      item("download", tr("下载"), actions.onDownload),
    ],
    [
      item("cut", tr("剪切"), actions.onCut),
      item("copy", tr("复制"), actions.onCopy),
      item("paste", tr("粘贴"), actions.onPaste, { disabled: !actions.canPaste }),
    ],
    [
      item("copyPath", tr("复制路径"), actions.onCopyPath),
      item("copyName", tr("复制名称"), actions.onCopyName),
    ],
    [
      item("properties", tr("属性"), actions.onProperties),
      item("chmod", tr("修改权限"), actions.onChmod),
    ],
    [
      item("rename", tr("重命名"), actions.onRename),
      item("delete", tr("删除"), actions.onDelete, { danger: true }),
    ],
  ];

  const items: MenuItems = [];
  for (const group of groups) {
    const visible = group.filter((entry) => entry !== null);
    if (!visible.length) continue;
    if (items.length) items.push({ type: "divider", key: `before-${visible[0].key}` });
    items.push(...visible);
  }
  return items;
}
