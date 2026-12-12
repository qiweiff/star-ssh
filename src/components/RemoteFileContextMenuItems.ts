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
    [selectionCount ? { key: "selectedCount", label: `已选择 ${selectionCount} 项`, disabled: true } : null],
    [
      item("createFile", "新建文件", actions.onCreateFile),
      item("createFolder", "新建文件夹", actions.onCreateFolder),
    ],
    [
      item("open", "打开", actions.onOpen),
      item("openTerminal", "打开终端", actions.onOpenTerminal),
      item("download", "下载", actions.onDownload),
    ],
    [
      item("cut", "剪切", actions.onCut),
      item("copy", "复制", actions.onCopy),
      item("paste", "粘贴", actions.onPaste, { disabled: !actions.canPaste }),
    ],
    [
      item("copyPath", "复制路径", actions.onCopyPath),
      item("copyName", "复制名称", actions.onCopyName),
    ],
    [
      item("properties", "属性", actions.onProperties),
      item("chmod", "修改权限", actions.onChmod),
    ],
    [
      item("rename", "重命名", actions.onRename),
      item("delete", "删除", actions.onDelete, { danger: true }),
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
