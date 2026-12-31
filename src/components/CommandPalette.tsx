import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Input, List, Modal, Typography } from "antd";
import { dockPanelLabels, isTabDockPanelKey, SYSTEM_MANAGEMENT_PANEL_KEYS } from "../utils/workspaceTabs";

const panelCommandKeys = [...Object.keys(dockPanelLabels).filter(isTabDockPanelKey), ...SYSTEM_MANAGEMENT_PANEL_KEYS];

type Props = {
  openConnectionManager: () => void;
  openKeyLibrary: () => void;
  openSyncSettings: () => void;
  openScriptManager: () => void;
  openScriptLibrary?: () => void;
  openPreferences: () => void;
  reconnect?: () => void;
  openWorkspacePanel: (key: (typeof panelCommandKeys)[number]) => void;
};

export function CommandPalette({
  openConnectionManager,
  openKeyLibrary,
  openSyncSettings,
  openScriptManager,
  openScriptLibrary,
  openPreferences,
  reconnect,
  openWorkspacePanel,
}: Props) {
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [restoreFocus, setRestoreFocus] = useState(true);
  const [commandQuery, setCommandQuery] = useState("");
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false);
  useEffect(() => {
    function handleCommandPaletteShortcut(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "p") {
        event.preventDefault();
        setCommandQuery("");
        setRestoreFocus(true);
        setCommandPaletteOpen(true);
        return;
      }
      const openDevtools =
        event.key === "F12" ||
        ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "i");
      if (import.meta.env.DEV && openDevtools) {
        event.preventDefault();
        void invoke("open_devtools").catch(() => undefined);
      }
    }
    window.addEventListener("keydown", handleCommandPaletteShortcut, true);
    return () => window.removeEventListener("keydown", handleCommandPaletteShortcut, true);
  }, []);

  const commandActions = [
    { label: "打开连接管理", keywords: "ssh server host", run: openConnectionManager },
    { label: "打开密钥库", keywords: "ssh key public private 公钥 私钥", run: openKeyLibrary },
    { label: "打开同步设置", keywords: "sync backup", run: openSyncSettings },
    ...(openScriptLibrary ? [{ label: "打开脚本库", keywords: "scripts terminal", run: openScriptLibrary }] : []),
    { label: "管理脚本库", keywords: "script command", run: openScriptManager },
    { label: "切换颜色主题", keywords: "theme color appearance 外观 配色 偏好", run: openPreferences },
    ...(reconnect ? [{
      label: "重新连接 SSH",
      keywords: "reconnect retry terminal",
      run: reconnect,
    }] : []),
    ...panelCommandKeys.map((key) => ({
      label: `打开${dockPanelLabels[key]}`,
      keywords: key === "server-settings" ? "server-settings 远端数据目录" : key,
      run: () => openWorkspacePanel(key),
    })),
    ...(import.meta.env.DEV ? [{
      label: "打开开发者工具",
      keywords: "devtools inspect f12 console",
      run: () => {
        void invoke("open_devtools").catch(() => undefined);
      },
    }] : []),
    { label: "查看快捷键", keywords: "keyboard help", run: () => setShortcutHelpOpen(true) },
  ];
  const normalizedCommandQuery = commandQuery.trim().toLowerCase();
  const visibleCommandActions = commandActions.filter((action) =>
    `${action.label} ${action.keywords}`.toLowerCase().includes(normalizedCommandQuery),
  );

  function runCommand(action: (typeof commandActions)[number]) {
    // Restoring xterm focus would send the picker’s navigation keys to SSH.
    setRestoreFocus(action.run !== openScriptLibrary);
    setCommandPaletteOpen(false);
    action.run();
  }

  return (
    <>
      <Modal
        open={commandPaletteOpen}
        title="命令面板"
        footer={null}
        width={560}
        destroyOnHidden
        focusable={{ focusTriggerAfterClose: restoreFocus }}
        onCancel={() => setCommandPaletteOpen(false)}
      >
        <Input
          autoFocus
          allowClear
          placeholder="搜索功能或操作…"
          value={commandQuery}
          onChange={(event) => setCommandQuery(event.target.value)}
          onPressEnter={() => visibleCommandActions[0] && runCommand(visibleCommandActions[0])}
        />
        <List
          className="command-palette-list"
          size="small"
          locale={{ emptyText: "没有匹配的命令" }}
          dataSource={visibleCommandActions}
          renderItem={(action) => (
            <List.Item className="command-palette-item" onClick={() => runCommand(action)}>
              {action.label}
            </List.Item>
          )}
        />
      </Modal>
      <Modal open={shortcutHelpOpen} title="快捷键" footer={null} onCancel={() => setShortcutHelpOpen(false)}>
        <List
          size="small"
          dataSource={[
            ["Ctrl + Shift + P", "打开命令面板"],
            ...(import.meta.env.DEV ? [["F12 / Ctrl + Shift + I", "打开开发者工具"]] : []),
            ["Ctrl + C / X / V", "文件管理器复制、剪切、粘贴。复制后可在桌面或文件夹中粘贴以下载"],
            ["Ctrl + S", "保存当前远程文件"],
            ["Esc", "关闭浮层或取消当前选择"],
          ]}
          renderItem={([shortcut, description]) => (
            <List.Item extra={<Typography.Text keyboard>{shortcut}</Typography.Text>}>
              {description}
            </List.Item>
          )}
        />
      </Modal>
    </>
  );
}
