import { localizeMessage, tr } from "../i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { usePanelData } from "../hooks/usePanelData";
import { PanelEmpty } from "./PanelData";
import { open } from "@tauri-apps/plugin-dialog";
import { openPath } from "@tauri-apps/plugin-opener";
import { App as AntApp, Dropdown } from "antd";
import { ArrowUpFromLine, ExternalLink } from "lucide-react";
import type { MenuProps } from "antd";
import type { Key, ReactNode } from "react";
import type {
  ConnectionPayload,
  FileTransferTask,
  FileTransferTaskDraft,
  LocalFileEntry,
  LocalFileList,
  RemoteFileEntry,
  RemoteFileList,
} from "../types";
import { parentRemotePath } from "../utils/remoteFiles";
import { dropUploadTargetFromEntry, pathFromDragPoint } from "../utils/dragDrop";
import {
  remoteFileActionInitialValue,
  runRemoteFileAction,
} from "../utils/remoteFileActions";
import {
  currentDirectoryNode,
  terminalPathFor,
  type RemoteFileNode,
} from "../utils/remoteFileTree";
import { remoteFileMenuItems } from "./RemoteFileContextMenuItems";
import { useRemoteFileProperties } from "./RemoteFileProperties";
import {
  RemoteFileActionPanel,
  type FileActionPanelState,
  type FileActionType,
} from "./RemoteFileActionPanel";
import { LocalExchangeFileColumn } from "./LocalExchangeFileColumn";
import {
  deleteConfirmationContent,
  useRemoteFileClipboard,
} from "../utils/remoteFileClipboard";
import { useRemoteDropUpload } from "../hooks/useRemoteDropUpload";
import { copyTextToClipboard } from "../utils/clipboard";
import { fileTransferActions } from "../utils/fileTransferActions";
import { useScopedModal } from "../utils/tabScopedModal";

type LocalFileExchangePanelProps = {
  connected: boolean;
  connection?: ConnectionPayload;
  connectionNotice?: ReactNode;
  onOpenTerminal: (path: string) => void;
  onOpenFile: (file: RemoteFileEntry) => void;
  onCreateTransferTasks: (tasks: FileTransferTaskDraft[]) => string[];
  onUpdateTransferTask: (id: string, patch: Partial<FileTransferTask>) => void;
  toolbarAction?: ReactNode;
};

export function LocalFileExchangePanel({
  connected,
  connection,
  connectionNotice,
  onOpenTerminal,
  onOpenFile,
  onCreateTransferTasks,
  onUpdateTransferTask,
  toolbarAction,
}: LocalFileExchangePanelProps) {
  const { message } = AntApp.useApp();
  const modal = useScopedModal();
  const remoteListRef = useRef<HTMLDivElement | null>(null);
  const remoteItemsRef = useRef<RemoteFileEntry[]>([]);
  const remotePathRef = useRef(connection?.username === "root" ? "/root" : ".");
  const [localPath, setLocalPath] = useState("");
  const [remotePath, setRemotePath] = useState(connection?.username === "root" ? "/root" : ".");
  const [localSelection, setLocalSelection] = useState<Key[]>([]);
  const [remoteSelection, setRemoteSelection] = useState<Key[]>([]);
  const [openingLocalPath, setOpeningLocalPath] = useState<string | null>(null);
  const [openingRemotePath, setOpeningRemotePath] = useState<string | null>(null);
  const openingLocalTokenRef = useRef(0);
  const openingRemoteTokenRef = useRef(0);
  const [localContextMenu, setLocalContextMenu] = useState<ContextMenuState<LocalFileEntry> | null>(null);
  const [remoteContextMenu, setRemoteContextMenu] = useState<ContextMenuState<RemoteFileEntry> | null>(null);
  const { clipboard: remoteClipboard, copy: copyRemoteItems, paste } = useRemoteFileClipboard(connection, modal);
  const [actionPanel, setActionPanel] = useState<FileActionPanelState | null>(null);
  const [actionValue, setActionValue] = useState("");
  const localDirectoryRef = useRef(localPath);
  const readLocalDirectory = useCallback(async () => ({
    listing: await invoke<LocalFileList>("local_file_list", {
      request: { path: localDirectoryRef.current || undefined },
    }),
    preserveSelection: true,
  }), []);
  const local = usePanelData("local-files", readLocalDirectory, { pollMs: connected ? 2_000 : undefined });
  const remoteRoot = connection?.username === "root" ? "/root" : ".";
  const readRemoteDirectory = useCallback(() =>
    invoke<RemoteFileList>("file_list", { request: { connection, path: remoteRoot } }),
  [connection, remoteRoot]);
  const remote = usePanelData(connected ? connection : undefined, readRemoteDirectory);
  const { openProperties, propertiesPopover } = useRemoteFileProperties(connection, () => void loadRemote(remotePathRef.current));
  const localItems = local.data?.listing.items ?? [];
  const remoteItems = remote.data?.items ?? [];
  const localParentPath = local.data?.listing.parentPath;
  const attemptedLocalPath = useRef<string | undefined>(undefined);
  const attemptedRemotePath = useRef<string | undefined>(undefined);
  remoteItemsRef.current = remoteItems;
  remotePathRef.current = remotePath;
  const selectedLocalItems = useMemo(
    () => localItems.filter((item) => localSelection.includes(item.path)),
    [localItems, localSelection],
  );
  const selectedRemoteItems = useMemo(
    () => remoteItems.filter((item) => remoteSelection.includes(item.path)),
    [remoteItems, remoteSelection],
  );

  function loadLocal(path?: string) {
    attemptedLocalPath.current = path;
    return local.refresh(async () => ({
      listing: await invoke<LocalFileList>("local_file_list", { request: { path } }),
      preserveSelection: false,
    }));
  }

  useEffect(() => {
    if (!local.data) return;
    const { listing, preserveSelection } = local.data;
    const changedDirectory = localDirectoryRef.current !== listing.path;
    localDirectoryRef.current = listing.path;
    if (!preserveSelection || changedDirectory) setLocalPath(listing.path);
    const available = new Set(listing.items.map((item) => item.path));
    setLocalSelection((keys) =>
      preserveSelection ? keys.filter((key) => available.has(String(key))) : [],
    );
  }, [local.data]);

  useEffect(() => {
    if (!remote.data) return;
    setRemotePath(remote.data.path);
    setRemoteSelection([]);
  }, [remote.data]);

  useEffect(() => {
    setRemotePath(remoteRoot);
    setRemoteSelection([]);
    setOpeningRemotePath(null);
    attemptedRemotePath.current = undefined;
    openingRemoteTokenRef.current += 1;
  }, [connection, connected, remoteRoot]);

  useEffect(() => {
    if (!localContextMenu && !remoteContextMenu && !actionPanel) {
      return;
    }

    function closeFloatingMenus(event: PointerEvent | MouseEvent) {
      const target = event.target;
      if (
        target instanceof Element &&
        (target.closest(".ant-dropdown") || target.closest(".file-action-panel"))
      ) {
        return;
      }
      setLocalContextMenu(null);
      setRemoteContextMenu(null);
      if (event.type === "contextmenu") {
        setActionPanel(null);
      }
    }

    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setLocalContextMenu(null);
        setRemoteContextMenu(null);
        setActionPanel(null);
      }
    }

    window.addEventListener("pointerdown", closeFloatingMenus, true);
    window.addEventListener("contextmenu", closeFloatingMenus, true);
    window.addEventListener("keydown", closeOnEscape, true);
    return () => {
      window.removeEventListener("pointerdown", closeFloatingMenus, true);
      window.removeEventListener("contextmenu", closeFloatingMenus, true);
      window.removeEventListener("keydown", closeOnEscape, true);
    };
  }, [actionPanel, localContextMenu, remoteContextMenu]);

  const remoteDropTarget = useRemoteDropUpload({
    enabled: Boolean(connection && connected),
    containerRef: remoteListRef,
    resolveTarget: resolveRemoteDropTarget,
    onDropPaths: (paths, targetDir) => void transfers.upload(paths, targetDir),
  });

  function loadRemote(path: string) {
    attemptedRemotePath.current = path;
    return remote.refresh(() => invoke<RemoteFileList>("file_list", { request: { connection, path } }));
  }

  async function chooseLocalFolder() {
    const selected = await open({ directory: true, multiple: false, title: tr("选择本地目录") });
    if (typeof selected === "string") {
      await loadLocal(selected);
    }
  }

  async function openLocalFolderInExplorer() {
    if (!localPath) {
      return;
    }
    try {
      await openPath(localPath);
    } catch (error) {
      message.error(localizeMessage(String(error)));
    }
  }

  const transfers = fileTransferActions({
    connection, createTasks: onCreateTransferTasks, updateTask: onUpdateTransferTask, message,
    afterUpload: () => loadRemote(remotePathRef.current),
    afterDownload: () => loadLocal(localDirectoryRef.current),
  });
  function uploadLocalItems(items: LocalFileEntry[]) {
    return transfers.upload(items.map((item) => item.path), remotePath);
  }
  function downloadRemoteItems(items: RemoteFileEntry[]) {
    return transfers.downloadToDirectory(items, localPath);
  }

  function localMenuItems() {
    const files = localContextMenu?.items ?? [];
    return [
      files.length > 0
        ? {
        key: "upload",
        label: files.length > 1 ? tr("上传 {0} 项", files.length) : tr("上传"),
        icon: <ArrowUpFromLine size={14} />,
        onClick: () => void uploadLocalItems(files),
      }
        : null,
      files.length > 0 ? { type: "divider" as const } : null,
      {
        key: "openExplorer",
        label: tr("在资源管理器打开"),
        icon: <ExternalLink size={14} />,
        onClick: () => void openLocalFolderInExplorer(),
      },
    ].filter(Boolean) as MenuProps["items"];
  }

  function remoteMenuItems() {
    if (!remoteContextMenu) {
      return [];
    }
    if (remoteContextMenu.mode === "selection") {
      return remoteFileMenuItems({
        onDownload: () => void downloadRemoteItems(remoteContextMenu.items),
        onCopy: () => copyRemoteItems(remoteContextMenu.items, "copy"),
        onCut: () => copyRemoteItems(remoteContextMenu.items, "cut"),
        onPaste: () => void pasteRemoteClipboard(remotePath),
        canPaste: Boolean(remoteClipboard),
        onCopyPath: () =>
          void copyTextToClipboard(remoteContextMenu.items.map((file) => file.path).join("\n")),
        onCopyName: () =>
          void copyTextToClipboard(remoteContextMenu.items.map((file) => file.name).join("\n")),
        onDelete: () => confirmDeleteRemoteItems(remoteContextMenu.items),
      }, remoteContextMenu.items.length);
    }

    const file = remoteContextMenu.file;
    if (!file) {
      return [];
    }
    return remoteFileMenuItems({
      onOpen: () => openRemoteFile(file),
      onOpenTerminal: () => onOpenTerminal(terminalPathFor(file)),
      onCreateFolder: () => openActionPanel("createFolder", file),
      onCreateFile: () => openActionPanel("createFile", file),
      onProperties: () => openProperties(file, remoteContextMenu),
      onChmod: () => openProperties(file, remoteContextMenu, "permissions"),
      onDownload: () => void downloadRemoteItems([file]),
      onCopy: () => copyRemoteItems([file], "copy"),
      onCut: () => copyRemoteItems([file], "cut"),
      onPaste: () =>
        void pasteRemoteClipboard(file.kind === "directory" ? file.path : parentRemotePath(file.path)),
      canPaste: Boolean(remoteClipboard),
      onCopyPath: () => void copyTextToClipboard(file.path),
      onCopyName: () => void copyTextToClipboard(file.name),
      onRename: () => openActionPanel("rename", file),
      onDelete: () => confirmDeleteRemoteItems([file]),
    });
  }

  async function enterLocalDirectory(nextPath: string) {
    const token = ++openingLocalTokenRef.current;
    setOpeningLocalPath(nextPath);
    try {
      await loadLocal(nextPath);
    } finally {
      if (token === openingLocalTokenRef.current) {
        setOpeningLocalPath(null);
      }
    }
  }

  async function enterRemoteDirectory(nextPath: string) {
    const token = ++openingRemoteTokenRef.current;
    setOpeningRemotePath(nextPath);
    try {
      await loadRemote(nextPath);
    } finally {
      if (token === openingRemoteTokenRef.current) {
        setOpeningRemotePath(null);
      }
    }
  }

  function openRemoteFile(file: RemoteFileEntry) {
    if (file.kind === "directory") {
      void enterRemoteDirectory(file.path);
      return;
    }
    onOpenFile(file);
  }

  function openActionPanel(type: FileActionType, file: RemoteFileNode) {
    setActionValue(remoteFileActionInitialValue(type, file));
    setActionPanel({
      type,
      file,
      x: Math.max(8, Math.min(remoteContextMenu?.x ?? 0, window.innerWidth - 280)),
      y: Math.max(8, Math.min(remoteContextMenu?.y ?? 0, window.innerHeight - 180)),
    });
    setRemoteContextMenu(null);
  }

  async function submitActionPanel() {
    if (!connection || !actionPanel) {
      return;
    }

    try {
      const result = await runRemoteFileAction({
        connection,
        type: actionPanel.type,
        file: actionPanel.file,
        value: actionValue,
      });
      if (!result) {
        return;
      }
      message.success(result.message);
      setActionPanel(null);
      if (actionPanel.type === "delete") {
        remote.setData((listing) => ({ ...listing, items: listing.items.filter((item) => item.path !== actionPanel.file.path) }));
        setRemoteSelection((keys) => keys.filter((key) => String(key) !== actionPanel.file.path));
      }
      await loadRemote(remotePath);
    } catch (error) {
      message.error(localizeMessage(String(error)));
    }
  }

  function pasteRemoteClipboard(targetDir: string) {
    return paste(targetDir, () => loadRemote(remotePathRef.current));
  }

  function confirmDeleteRemoteItems(files: RemoteFileEntry[]) {
    if (!connection || files.length === 0) {
      return;
    }
    modal.confirm({
      title: tr("删除 {0} 项？", files.length),
      content: deleteConfirmationContent(files),
      okText: tr("删除"),
      okButtonProps: { danger: true },
      cancelText: tr("取消"),
      onOk: async () => {
        const deleted: RemoteFileEntry[] = [];
        try {
          for (const file of files) {
            await runRemoteFileAction({ connection, type: "delete", file, value: "" });
            deleted.push(file);
          }
          message.success(tr("已删除"));
        } catch (error) {
          message.error(localizeMessage(String(error)));
        } finally {
          if (deleted.length > 0) {
            const deletedPaths = new Set(deleted.map((file) => file.path));
            remote.setData((listing) => ({ ...listing, items: listing.items.filter((item) => !deletedPaths.has(item.path)) }));
            setRemoteSelection([]);
            await loadRemote(remotePath);
          }
        }
      },
    });
  }

  function openLocalContextMenu(file: LocalFileEntry, x: number, y: number) {
    const selection = localSelection.includes(file.path) ? selectedLocalItems : [file];
    setLocalSelection((keys) => (keys.includes(file.path) ? keys : [file.path]));
    setLocalContextMenu({ file, items: selection, x, y, mode: selection.length > 1 ? "selection" : "single" });
    setRemoteContextMenu(null);
  }

  function openRemoteContextMenu(file: RemoteFileEntry, x: number, y: number) {
    const selection = remoteSelection.includes(file.path) ? selectedRemoteItems : [file];
    setRemoteSelection((keys) => (keys.includes(file.path) ? keys : [file.path]));
    setRemoteContextMenu({ file, items: selection, x, y, mode: selection.length > 1 ? "selection" : "single" });
    setLocalContextMenu(null);
    setActionPanel(null);
  }

  function resolveRemoteDropTarget(x: number, y: number) {
    const rowPath = pathFromDragPoint(remoteListRef.current, "[data-path]", "path", x, y);
    const file = rowPath ? remoteItemsRef.current.find((item) => item.path === rowPath) : undefined;
    return dropUploadTargetFromEntry(file, remotePathRef.current);
  }

  if (!connected) {
    return connectionNotice ?? <PanelEmpty>{tr("SSH 未连接")}</PanelEmpty>;
  }

  return (
    <section className="workspace-panel workspace-panel-framed local-exchange-panel">
      <div className="local-exchange-columns">
        <LocalExchangeFileColumn<LocalFileEntry>
          title={tr("本机")}
          path={localPath}
          state={{ ...local, refresh: () => loadLocal(attemptedLocalPath.current ?? localDirectoryRef.current) }}
          items={localItems}
          selectedKeys={localSelection}
          onSelect={setLocalSelection}
          onPathChange={setLocalPath}
          onOpenPath={() => void chooseLocalFolder()}
          onParent={localParentPath ? () => void loadLocal(localParentPath) : undefined}
          onRefresh={() => void loadLocal(localPath)}
          headerActions={toolbarAction}
          openPathLabel={tr("选择")}
          openingPath={openingLocalPath}
          onOpenItem={(item) => {
            if (item.kind === "directory") {
              void enterLocalDirectory(item.path);
            }
          }}
          onOpenContextMenu={openLocalContextMenu}
          onOpenDirectoryContextMenu={(x, y) => {
            setLocalContextMenu({ items: [], x, y, mode: "single" });
            setRemoteContextMenu(null);
          }}
        />
        <LocalExchangeFileColumn<RemoteFileEntry>
          title={tr("远程")}
          path={remotePath}
          state={{ ...remote, refresh: () => loadRemote(attemptedRemotePath.current ?? remoteRoot) }}
          items={remoteItems}
          selectedKeys={remoteSelection}
          listRef={remoteListRef}
          dropTarget={remoteDropTarget}
          onSelect={setRemoteSelection}
          onPathChange={setRemotePath}
          onOpenPath={() => void loadRemote(remotePath)}
          onParent={remotePath !== "/" ? () => void loadRemote(parentRemotePath(remotePath)) : undefined}
          onRefresh={() => void loadRemote(remotePath)}
          openingPath={openingRemotePath}
          onOpenItem={(item) => {
            if (item.kind === "directory") {
              void enterRemoteDirectory(item.path);
              return;
            }
            onOpenFile(item);
          }}
          onOpenContextMenu={openRemoteContextMenu}
          onOpenDirectoryContextMenu={(x, y) => {
            const directory = currentDirectoryNode(remotePath);
            setRemoteContextMenu({ file: directory, items: [directory], x, y, mode: "single" });
            setLocalContextMenu(null);
          }}
        />
      </div>
      <Dropdown
        open={Boolean(localContextMenu)}
        trigger={[]}
        getPopupContainer={() => document.body}
        menu={{ items: localMenuItems(), onClick: () => setLocalContextMenu(null) }}
        onOpenChange={(open) => {
          if (!open) {
            setLocalContextMenu(null);
          }
        }}
      >
        <span
          className="file-context-anchor"
          style={localContextMenu ? { left: localContextMenu.x, top: localContextMenu.y } : undefined}
        />
      </Dropdown>
      <Dropdown
        open={Boolean(remoteContextMenu)}
        trigger={[]}
        getPopupContainer={() => document.body}
        overlayClassName="remote-file-context-menu"
        menu={{ items: remoteMenuItems(), onClick: () => setRemoteContextMenu(null) }}
        onOpenChange={(open) => {
          if (!open) {
            setRemoteContextMenu(null);
          }
        }}
      >
        <span
          className="file-context-anchor"
          style={remoteContextMenu ? { left: remoteContextMenu.x, top: remoteContextMenu.y } : undefined}
        />
      </Dropdown>
      {propertiesPopover}
      {actionPanel ? (
        <RemoteFileActionPanel
          panel={actionPanel}
          value={actionValue}
          onValueChange={setActionValue}
          onCancel={() => setActionPanel(null)}
          onSubmit={() => void submitActionPanel()}
        />
      ) : null}
    </section>
  );
}

type ContextMenuState<T extends LocalFileEntry | RemoteFileEntry> = {
  file?: T;
  items: T[];
  x: number;
  y: number;
  mode: "single" | "selection";
};
