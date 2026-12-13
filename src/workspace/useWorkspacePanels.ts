import { useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { App } from "antd";
import type { TerminalTabs } from "../hooks/useTerminalTabs";
import type { UpdateLayout } from "../hooks/useWorkspaceLayout";
import type { RemoteEditorOpenRequest, RemoteFileEntry, TerminalTab, TmuxSessionInfo } from "../types";
import { type DockSide, type WorkspaceAddKey, filePanelTabKey } from "../utils/workspaceTabs";
import {
  activatePanel,
  orderKey,
  placePanel,
  removePanel,
  type DropPosition,
  type WorkspaceLayout,
  type WorkspacePanel,
} from "./layout";
import type { WorkspaceDrop } from "./tabDrag";
import type { TabMenus } from "./useTabMenus";

export function useWorkspacePanels(
  tab: TerminalTab,
  terminals: TerminalTabs,
  layout: WorkspaceLayout,
  updateLayout: UpdateLayout,
) {
  const { message } = App.useApp();
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const paneIds = useRef<string[]>([]);
  paneIds.current = tab.terminalPanes.map((pane) => pane.id);
  const [firstFileId] = useState(
    () =>
      layout.extraFiles.reduce((max, file) => Math.max(max, Number(/(\d+)$/.exec(file.id)?.[1] ?? 0)), 0) + 1,
  );
  const nextFileId = useRef(firstFileId);
  const nextRequestId = useRef(0);
  const [editorRequest, setEditorRequest] = useState<RemoteEditorOpenRequest>();
  const [pathRequests, setPathRequests] = useState<Record<string, { id: number; path: string }>>({});

  function update(change: (current: WorkspaceLayout) => WorkspaceLayout) {
    if (mounted.current) updateLayout(tab.id, change);
  }
  function activate(side: DockSide, key: string) {
    update((state) => activatePanel(state, side, key));
    if (paneIds.current.includes(key)) terminals.setActiveTerminalPane(tab.id, key);
  }
  function place(panel: WorkspacePanel, side: DockSide, position?: DropPosition) {
    const ids = paneIds.current;
    update((state) => placePanel(state, tab.id, ids, panel, side, position));
  }
  function addFile(side: DockSide, copy?: { source: string; title: string }) {
    const panel = { kind: "files", id: `file-${nextFileId.current++}` } as const;
    const key = filePanelTabKey(panel.id);
    const ids = paneIds.current;
    update((state) => {
      const next = placePanel(state, tab.id, ids, panel, side, { targetKey: copy?.source, after: true });
      if (copy) {
        next.titles = { ...next.titles, [key]: copy.title };
        const snapshot = state.snapshots[copy.source];
        if (snapshot) next.snapshots = { ...next.snapshots, [key]: snapshot };
      }
      return next;
    });
    return key;
  }
  function addTerminal(side: DockSide, path: string, copy?: { source: string; title: string }) {
    const ids = paneIds.current;
    void terminals.openTerminalAtPath(tab.id, path, {
      title: copy?.title,
      onCreated: (id) => {
        const panel = { kind: "terminal", id } as const;
        update((state) => {
          const next = placePanel(state, tab.id, ids, panel, side, { targetKey: copy?.source, after: true });
          if (copy) next.titles = { ...next.titles, [orderKey(panel)]: copy.title };
          return next;
        });
      },
    });
  }
  function openItem(side: DockSide, key: WorkspaceAddKey) {
    if (key === "files") addFile(side);
    else if (key === "terminal") addTerminal(side, ".");
    else place({ kind: "dock", id: key }, side);
  }
  function openFile(file: RemoteFileEntry, options?: Pick<RemoteEditorOpenRequest, "afterSave" | "sourceDirectory">) {
    setEditorRequest({ ...options, file, id: ++nextRequestId.current });
  }
  function openPath(path: string) {
    const key = addFile("left");
    update((state) => ({ ...state, expandedFile: undefined }));
    const request = { id: ++nextRequestId.current, path };
    setPathRequests((items) => ({ ...items, [key]: request }));
  }
  function clearPathRequest(key: string, id?: number) {
    setPathRequests((items) => {
      if (!items[key] || (id !== undefined && id !== items[key].id)) return items;
      const next = { ...items };
      delete next[key];
      return next;
    });
  }
  function close(panel: WorkspacePanel) {
    const forget = () => update((state) => removePanel(state, tab.id, panel));
    if (panel.kind === "terminal") {
      void terminals
        .closeTerminalPane(tab.id, panel.id, forget)
        .catch((error) => message.error(String(error)));
    } else {
      if (panel.kind === "files") clearPathRequest(orderKey(panel));
      forget();
    }
  }
  function copy(panel: WorkspacePanel, side: DockSide, title: string) {
    const options = { source: orderKey(panel), title };
    if (panel.kind === "files") addFile(side, options);
    if (panel.kind === "terminal") {
      const source = tab.terminalPanes.find((pane) => pane.id === panel.id);
      if (source) addTerminal(side, source.path ?? ".", options);
    }
  }
  function drop(panel: WorkspacePanel, target: WorkspaceDrop) {
    place(panel, target.side, target);
    if (panel.kind === "terminal") {
      if (target.side === "right") {
        const targetId = target.targetKey?.startsWith("terminal:")
          ? target.targetKey.slice("terminal:".length)
          : undefined;
        terminals.reorderTerminalPane(tab.id, panel.id, targetId, target.after);
      }
      terminals.setActiveTerminalPane(tab.id, panel.id);
    }
  }
  function openCommand(title: string, command: string) {
    const id = terminals.openTerminalWithCommand(tab.id, title, command);
    if (id) update((state) => activatePanel(state, "right", id));
  }
  function openTmux(session: TmuxSessionInfo, sessions: TmuxSessionInfo[]) {
    if (!mounted.current) return;
    const pane = terminals.openTmux(tab.id, tab.target, session, sessions);
    if (!pane) throw new Error("SSH 连接已变化，请刷新后重试");
    updateLayout(pane.tabId, (state) => {
      const side = state.leftPaneIds.includes(pane.paneId) ? "left" : "right";
      return activatePanel({ ...state, expandedFile: undefined }, side, pane.paneId);
    });
  }
  function closable(panel: WorkspacePanel) {
    return panel.kind === "terminal"
      ? tab.terminalPanes.length > 1
      : panel.kind !== "files" || Boolean(panel.id);
  }
  function openContextMenu(
    event: MouseEvent<HTMLElement>,
    menus: TabMenus,
    side: DockSide,
    panels: WorkspacePanel[],
    key: string,
    title: string,
  ) {
    const index = panels.findIndex((panel) => orderKey(panel) === key);
    const panel = panels[index];
    if (!panel) return;
    const right = panels.slice(index + 1).filter(closable);
    const others = panels.filter((item) => item !== panel && closable(item));
    const position = { x: event.clientX, y: event.clientY };
    menus.openTabContextMenu(event, {
      items: [
        { key: "close", label: "关闭", disabled: !closable(panel) },
        { key: "rename", label: "重命名" },
        { key: "copy", label: "复制", disabled: panel.kind === "dock" },
        { key: "close-right", label: "关闭右边", disabled: !right.length },
        { key: "close-other", label: "关闭其他", disabled: !others.length },
      ],
      onClick: ({ key: action }) => {
        switch (action) {
          case "close":
            close(panel);
            break;
          case "rename":
            menus.rename(title, position, (name) =>
              update((state) => ({ ...state, titles: { ...state.titles, [key]: name } })),
            );
            break;
          case "copy":
            copy(panel, side, title);
            break;
          case "close-right":
            right.forEach(close);
            break;
          case "close-other":
            others.forEach(close);
            break;
        }
      },
    });
  }
  return {
    update,
    activate,
    openItem,
    openFile,
    openPath,
    openCommand,
    openTmux,
    close,
    closable,
    drop,
    openContextMenu,
    openTerminal: (path: string) => {
      terminals.setActiveTabId(tab.id);
      addTerminal("right", path);
    },
    editorRequest,
    clearEditorRequest: (id: number) =>
      setEditorRequest((request) => (request?.id === id ? undefined : request)),
    pathRequests,
    clearPathRequest,
  };
}
