import { localizeMessage, mark, tr } from "../i18n";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open } from "@tauri-apps/plugin-dialog";
import {
  App as AntApp,
  Button,
  Dropdown,
  Space,
  Table,
  Typography,
} from "antd";
import {
  ChevronDown,
  ChevronRight,
} from "lucide-react";
import type {
  ConnectionPayload,
  FileTransferTask,
  FileTransferTaskDraft,
  RemoteFileEntry,
  RemoteFileList,
} from "../types";
import { appErrorMessage, errorText } from "../utils/errors";
import { finishRemoteFileDrag, startRemoteFileDrag } from "../utils/remoteFileDrag";
import { parentRemotePath, remotePathsEqual } from "../utils/remoteFiles";
import {
  isRemotePathAffectedByFile,
  remoteFileActionInitialValue,
  runRemoteFileAction,
} from "../utils/remoteFileActions";
import {
  dropUploadTargetFromEntry,
  isPointInsideElement,
  pathFromDragPoint,
  visibleDropRowPath,
  type DropUploadTarget,
} from "../utils/dragDrop";
import {
  applyRootListing,
  clampFloatingPanelPosition,
  currentDirectoryNode,
  fileNodeExists,
  flattenVisibleFiles,
  removeFileNodes,
  replaceDirectoryListing,
  sortedExpandedDirectoryPaths,
  terminalPathFor,
  toFileNodes,
  updateFileNode,
  type RemoteFileNode,
  type VisibleRemoteFileNode,
} from "../utils/remoteFileTree";
import { clickSelection } from "../utils/selection";
import {
  connectionStorageKey,
  fileManagerConnectionKey,
  readStoredValue,
  writeStoredValue,
} from "../utils/appStorage";
import {
  deleteConfirmationContent,
  useRemoteFileClipboard,
} from "../utils/remoteFileClipboard";
import { FileTypeIcon } from "./FileTypeIcon";
import { copyTextToClipboard } from "../utils/clipboard";
import { fileTransferActions } from "../utils/fileTransferActions";
import {
  RemoteFileActionPanel,
  type FileActionPanelState,
  type FileActionType,
} from "./RemoteFileActionPanel";
import { remoteFileMenuItems } from "./RemoteFileContextMenuItems";
import { useRemoteFileProperties } from "./RemoteFileProperties";
import { PanelDataError, PanelEmpty, PanelLoading } from "./PanelData";
import { LoadingIcon, LoadingStatus } from "./Loading";
import { RemoteFileToolbar } from "./RemoteFileToolbar";
import { FileInfoTooltip } from "./FileInfoTooltip";
import { useScopedModal } from "../utils/tabScopedModal";
import { useWorkspaceActive } from "../utils/workspaceActivity";

type RemoteFileManagerProps = {
  connection?: ConnectionPayload;
  connected: boolean;
  connectionNotice?: ReactNode;
  autoLoad: boolean;
  initialPath?: string;
  openPathRequest?: { id: number; path: string };
  onOpenPathRequestHandled?: (id: number) => void;
  stateSnapshot?: RemoteFileManagerSnapshot;
  onStateSnapshotChange?: (snapshot: RemoteFileManagerSnapshot) => void;
  persistConnectionPath?: boolean;
  onOpenTerminal?: (path: string) => void;
  onOpenFile?: (file: RemoteFileEntry) => void;
  onCreateTransferTasks: (tasks: FileTransferTaskDraft[]) => string[];
  onUpdateTransferTask: (id: string, patch: Partial<FileTransferTask>) => void;
  extraToolbarActions?: ReactNode;
};

type ContextMenuState = {
  file: RemoteFileNode;
  x: number;
  y: number;
  mode: "single" | "selection";
};

type HoverInfoState = {
  file: VisibleRemoteFileNode;
  x: number;
  y: number;
};

type DirectoryReadError = {
  path: string;
  scope: "folder" | "child";
  history?: "back" | "forward";
  stopped?: boolean;
  title: string;
  detail?: string;
};

function directoryReadError(path: string, scope: DirectoryReadError["scope"], error: unknown): DirectoryReadError {
  const detail = errorText(error);
  return /\bno such (file|path)\b/i.test(detail)
    ? { path, scope, title: mark("目录不存在") }
    : { path, scope, title: mark("无法读取目录"), detail };
}

export type RemoteFileManagerSnapshot = {
  connectionKey: string;
  path: string;
  pathInput: string;
  files: RemoteFileNode[];
  expandedRowKeys: string[];
  selectedPaths: string[];
  lastSelectedPath: string | null;
  manualLoadEnabled: boolean;
  loaded: boolean;
};

function connectionSnapshot(
  connection: ConnectionPayload | undefined,
  connectionKey: string,
  panel: RemoteFileManagerSnapshot | undefined,
) {
  if (!connection) return undefined;
  if (panel?.connectionKey === connectionKey) return panel;
  const saved = readStoredValue<RemoteFileManagerSnapshot | undefined>(
    connectionStorageKey("file-manager", connection),
    undefined,
  );
  return saved?.connectionKey === connectionKey ? saved : undefined;
}

export function RemoteFileManager({
  connection,
  connected,
  connectionNotice,
  autoLoad,
  initialPath,
  openPathRequest,
  onOpenPathRequestHandled,
  stateSnapshot,
  onStateSnapshotChange,
  persistConnectionPath = false,
  onOpenTerminal,
  onOpenFile,
  onCreateTransferTasks,
  onUpdateTransferTask,
  extraToolbarActions,
}: RemoteFileManagerProps) {
  const { message } = AntApp.useApp();
  const modal = useScopedModal();
  const workspaceActive = useWorkspaceActive();
  const managerRef = useRef<HTMLElement | null>(null);
  const dragClearTimerRef = useRef<number | null>(null);
  const dropUploadTargetRef = useRef<string | null>(null);
  const remoteDragActiveRef = useRef(false);
  const suppressOpenAfterDragRef = useRef(false);
  const suppressOpenAfterDragTimerRef = useRef<number | null>(null);
  const hoverFrameRef = useRef<number | null>(null);
  const tableScrollRef = useRef<HTMLDivElement | null>(null);
  const [tableScrollY, setTableScrollY] = useState(600);
  const rootPath = initialPath || ".";
  const connectionKey = connection ? fileManagerConnectionKey(connection) : "";
  const lastConnectionKeyRef = useRef(connectionKey);
  const connectionTransitioning = lastConnectionKeyRef.current !== connectionKey;
  const fileLoadGenerationRef = useRef(0);
  const fileTreeGenerationRef = useRef(0);
  const startedOpenPathRequestRef = useRef<number | undefined>(undefined);
  const onStateSnapshotChangeRef = useRef(onStateSnapshotChange);
  const onOpenPathRequestHandledRef = useRef(onOpenPathRequestHandled);
  // The parent keys snapshots by SSH workspace and file-panel id. Keeping the
  // panel snapshot authoritative prevents sibling file panels on the same SSH
  // connection from overwriting each other's paths.
  const [initialSnapshot] = useState(() =>
    connectionSnapshot(connection, connectionKey, stateSnapshot),
  );
  const [path, setPath] = useState(initialSnapshot?.path ?? rootPath);
  const [pathInput, setPathInput] = useState(initialSnapshot?.pathInput ?? rootPath);
  const [read, setRead] = useState<{
    path: string; generation: number; startedAt: number; history?: DirectoryReadError["history"];
  }>();
  const loading = !!read;
  const [readError, setReadError] = useState<DirectoryReadError | null>(null);
  const [files, setFiles] = useState<RemoteFileNode[]>(initialSnapshot?.files ?? []);
  const [expandedRowKeys, setExpandedRowKeys] = useState<string[]>(initialSnapshot?.expandedRowKeys ?? []);
  const [selectedPaths, setSelectedPaths] = useState<string[]>(initialSnapshot?.selectedPaths ?? []);
  const [lastSelectedPath, setLastSelectedPath] = useState<string | null>(initialSnapshot?.lastSelectedPath ?? null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [actionPanel, setActionPanel] = useState<FileActionPanelState | null>(null);
  const [actionValue, setActionValue] = useState("");
  const [hoverInfo, setHoverInfo] = useState<HoverInfoState | null>(null);
  const clearFileHover = useCallback(() => {
    if (hoverFrameRef.current !== null) {
      window.cancelAnimationFrame(hoverFrameRef.current);
      hoverFrameRef.current = null;
    }
    setHoverInfo(null);
  }, []);
  const [dropUploadTarget, setDropUploadTarget] = useState<DropUploadTarget | null>(null);
  const [manualLoadEnabled, setManualLoadEnabled] = useState(initialSnapshot?.manualLoadEnabled ?? false);
  const [loaded, setLoaded] = useState(initialSnapshot?.loaded ?? false);
  const [backPaths, setBackPaths] = useState<string[]>([]);
  const [forwardPaths, setForwardPaths] = useState<string[]>([]);
  const { clipboard: remoteClipboard, copy: copyFilesToRemoteClipboard, paste } = useRemoteFileClipboard(connection, modal);
  const canUseFiles = Boolean(connection && connected);
  const shouldLoadFiles = canUseFiles && (autoLoad || manualLoadEnabled || Boolean(openPathRequest));
  const visibleFiles = useMemo(
    () => flattenVisibleFiles(files, expandedRowKeys),
    [expandedRowKeys, files],
  );
  const visibleFilesRef = useRef<VisibleRemoteFileNode[]>(visibleFiles);
  const filesRef = useRef<RemoteFileNode[]>(files);
  visibleFilesRef.current = visibleFiles;
  filesRef.current = files;
  const selectedFiles = useMemo(
    () => visibleFiles.filter((file) => selectedPaths.includes(file.path)),
    [selectedPaths, visibleFiles],
  );
  const dropRowPath = visibleDropRowPath(dropUploadTarget, visibleFiles);

  useEffect(() => {
    if (!workspaceActive) {
      clearFileHover();
      return;
    }
    window.addEventListener("blur", clearFileHover);
    return () => window.removeEventListener("blur", clearFileHover);
  }, [clearFileHover, workspaceActive]);

  const closeContextMenu = useCallback(() => {
    setContextMenu(null);
  }, []);

  const closeFloatingActions = useCallback(() => {
    setContextMenu(null);
    setActionPanel(null);
  }, []);

  useEffect(() => {
    onStateSnapshotChangeRef.current = onStateSnapshotChange;
  }, [onStateSnapshotChange]);

  useEffect(() => {
    onOpenPathRequestHandledRef.current = onOpenPathRequestHandled;
  }, [onOpenPathRequestHandled]);

  useEffect(() => {
    const el = tableScrollRef.current;
    if (!el) {
      return;
    }
    const updateHeight = () => {
      const height = el.clientHeight;
      if (height > 0) {
        setTableScrollY((previous) => (previous === height ? previous : height));
      }
    };
    updateHeight();
    const observer = new ResizeObserver(updateHeight);
    observer.observe(el);
    return () => observer.disconnect();
  }, [shouldLoadFiles]);

  useEffect(() => {
    if (connectionTransitioning) {
      return;
    }
    const snapshot = {
      connectionKey,
      path,
      pathInput,
      files,
      expandedRowKeys,
      selectedPaths,
      lastSelectedPath,
      manualLoadEnabled,
      loaded,
    };
    onStateSnapshotChangeRef.current?.(snapshot);
  }, [connectionKey, connectionTransitioning, expandedRowKeys, files, lastSelectedPath, loaded, manualLoadEnabled, path, pathInput, selectedPaths]);

  useEffect(() => {
    if (
      !connection ||
      !connectionKey ||
      !persistConnectionPath ||
      connectionTransitioning
    ) {
      return;
    }
    // Connection history is only a fallback for a panel that has never been
    // used with this connection. Panel-specific snapshots always take priority.
    writeStoredValue(connectionStorageKey("file-manager", connection), {
      connectionKey,
      path,
      pathInput,
      files: [],
      expandedRowKeys: [],
      selectedPaths: [],
      lastSelectedPath: null,
      manualLoadEnabled,
      loaded: false,
    } satisfies RemoteFileManagerSnapshot);
  }, [connection, connectionKey, connectionTransitioning, manualLoadEnabled, path, pathInput, persistConnectionPath]);

  const loadFiles = useCallback(async (
    nextPath: string,
    options: {
      preserveView?: boolean;
      history?: DirectoryReadError["history"];
      expandedDirectoryPaths?: string[];
    } = {},
  ) => {
    if (!connection) {
      return;
    }

    const loadGeneration = ++fileLoadGenerationRef.current;
    const isCurrentLoad = () =>
      loadGeneration === fileLoadGenerationRef.current &&
      lastConnectionKeyRef.current === connectionKey;
    setReadError(null);
    setRead({ path: nextPath, generation: loadGeneration, startedAt: Date.now(), history: options.history });
    try {
      const result = await invoke<RemoteFileList>("file_list", {
        request: { connection, path: nextPath },
      });
      if (!isCurrentLoad()) return;
      const shouldPreserveView = options.preserveView && remotePathsEqual(result.path, path);
      const expandedListings: { path: string; items: RemoteFileEntry[] }[] = [];
      let expandedReadError: DirectoryReadError | null = null;
      if (options.expandedDirectoryPaths?.length) {
        for (const directoryPath of sortedExpandedDirectoryPaths(options.expandedDirectoryPaths)) {
          if (!isCurrentLoad()) return;
          if (remotePathsEqual(directoryPath, result.path)) {
            continue;
          }
          try {
            const childResult = await invoke<RemoteFileList>("file_list", {
              request: { connection, path: directoryPath },
            });
            expandedListings.push({ path: directoryPath, items: childResult.items });
          } catch (error) {
            expandedReadError ??= directoryReadError(directoryPath, "child", error);
          }
        }
      }
      if (!isCurrentLoad()) return;
      // Commit history only after the requested directory has actually loaded.
      if (options.history === "back") {
        setBackPaths((items) => items.slice(0, -1));
        setForwardPaths((items) => [path, ...items].slice(0, 50));
      } else if (options.history === "forward") {
        setForwardPaths((items) => items.slice(1));
        setBackPaths((items) => [...items.slice(-49), path]);
      } else if (!remotePathsEqual(result.path, path) && loaded) {
        setBackPaths((items) => [...items.slice(-49), path]);
        setForwardPaths([]);
      }
      if (!shouldPreserveView) fileTreeGenerationRef.current += 1;
      setFiles((current) => {
        let next = shouldPreserveView
          ? applyRootListing(current, result.items)
          : toFileNodes(result.items);
        for (const listing of expandedListings) {
          if (fileNodeExists(next, listing.path)) {
            next = replaceDirectoryListing(next, listing.path, listing.items);
          }
        }
        return next;
      });
      setPath(result.path);
      setPathInput(result.path);
      if (!shouldPreserveView) {
        setExpandedRowKeys([]);
        setSelectedPaths([]);
        setLastSelectedPath(null);
      }
      setLoaded(true);
      setReadError(expandedReadError);
    } catch (error) {
      if (isCurrentLoad()) {
        if (loaded) setPathInput(path);
        setReadError({ ...directoryReadError(nextPath, "folder", error), history: options.history });
      }
    } finally {
      if (isCurrentLoad()) setRead(undefined);
    }
  }, [connection, connectionKey, loaded, path]);

  function stopWaiting() {
    if (!read || fileLoadGenerationRef.current !== read.generation) return;
    fileLoadGenerationRef.current += 1;
    setRead(undefined);
    if (loaded) setPathInput(path);
    setReadError({ path: read.path, history: read.history, scope: "folder", title: mark("已停止等待"), stopped: true });
  }

  async function navigateBack() {
    const target = backPaths[backPaths.length - 1];
    if (!target) return;
    await loadFiles(target, { history: "back" });
  }

  async function navigateForward() {
    const target = forwardPaths[0];
    if (!target) return;
    await loadFiles(target, { history: "forward" });
  }

  const refreshDirectoryNode = useCallback(async (directoryPath: string) => {
    if (!connection) {
      return;
    }
    const refreshingRoot = remotePathsEqual(directoryPath, path);
    const treeGeneration = fileTreeGenerationRef.current;
    const isCurrentTree = () =>
      treeGeneration === fileTreeGenerationRef.current &&
      lastConnectionKeyRef.current === connectionKey;
    if (!refreshingRoot && !fileNodeExists(filesRef.current, directoryPath)) {
      await refreshDirectoryNode(path);
      return;
    }
    if (!refreshingRoot) {
      setFiles((items) =>
        updateFileNode(items, directoryPath, (item) => ({
          ...item,
          loadingChildren: true,
        })),
      );
    }
    try {
      const result = await invoke<RemoteFileList>("file_list", {
        request: { connection, path: directoryPath },
      });
      const listingIsRoot = refreshingRoot || remotePathsEqual(result.path, path);
      if (!isCurrentTree()) return;
      setFiles((items) =>
        listingIsRoot
          ? applyRootListing(items, result.items)
          : replaceDirectoryListing(items, directoryPath, result.items),
      );
      setReadError((current) => current && remotePathsEqual(current.path, directoryPath) ? null : current);
    } catch (error) {
      if (!isCurrentTree()) return;
      setReadError(directoryReadError(directoryPath, refreshingRoot ? "folder" : "child", error));
      if (!refreshingRoot) {
        setFiles((items) =>
          updateFileNode(items, directoryPath, (item) => ({
            ...item,
            loadingChildren: false,
          })),
        );
      }
    }
  }, [connection, connectionKey, path]);

  function refreshCurrentTree(nextPath = path) {
    const preserveView = remotePathsEqual(path, nextPath);
    return loadFiles(nextPath, {
      preserveView,
      expandedDirectoryPaths: preserveView ? expandedRowKeys : undefined,
    });
  }

  const { openProperties, propertiesPopover } = useRemoteFileProperties(connection, () => void refreshCurrentTree());

  function retryDirectoryRead(error: DirectoryReadError) {
    if (error.history) return loadFiles(error.path, { history: error.history });
    return error.scope === "folder"
      ? refreshCurrentTree(error.path)
      : refreshDirectoryNode(error.path);
  }

  // Create/rename/upload/paste must merge into the live tree. Reloading with a
  // flat listing would drop childNodes and leave expanded folders looking empty.
  const refreshDirectory = useCallback(async (directoryPath: string) => {
    await refreshDirectoryNode(directoryPath);
  }, [refreshDirectoryNode]);

  const refreshAffectedDirectories = useCallback(async (directoryPaths: string[]) => {
    const uniquePaths = Array.from(new Set(directoryPaths));
    for (const directoryPath of uniquePaths) {
      await refreshDirectory(directoryPath);
    }
  }, [refreshDirectory]);

  function remoteFileActionRefreshPath(type: FileActionType, file: RemoteFileEntry) {
    if (type === "createFolder" || type === "createFile") {
      return file.kind === "directory" ? file.path : parentRemotePath(file.path);
    }
    return parentRemotePath(file.path);
  }

  useEffect(() => {
    if (!shouldLoadFiles) {
      return;
    }

    let disposed = false;
    let unlisten: (() => void) | undefined;
    function clearDragTimer() {
      if (dragClearTimerRef.current !== null) {
        window.clearTimeout(dragClearTimerRef.current);
        dragClearTimerRef.current = null;
      }
    }
    function updateDropTarget(x: number, y: number) {
      const target = resolveDropUploadTarget(x, y);
      dropUploadTargetRef.current = target.targetDir;
      setDropUploadTarget(target);
    }
    function resetDragTimer() {
      clearDragTimer();
      dragClearTimerRef.current = window.setTimeout(() => {
        dropUploadTargetRef.current = null;
        setDropUploadTarget(null);
        dragClearTimerRef.current = null;
      }, 900);
    }
    function clearDragState() {
      clearDragTimer();
      dropUploadTargetRef.current = null;
      setDropUploadTarget(null);
    }
    void getCurrentWindow().onDragDropEvent((event) => {
      if (disposed) {
        return;
      }

      const payload = event.payload;
      if (remoteDragActiveRef.current) {
        clearDragState();
        return;
      }
      if (payload.type === "leave") {
        clearDragState();
        return;
      }
      if (payload.type === "enter" || payload.type === "over") {
        const inside = isPointInsideFileManager(payload.position.x, payload.position.y);
        if (inside) {
          updateDropTarget(payload.position.x, payload.position.y);
          resetDragTimer();
        } else {
          clearDragState();
        }
        return;
      }
      if (payload.type === "drop") {
        const inside = isPointInsideFileManager(payload.position.x, payload.position.y);
        const targetPath =
          dropUploadTargetRef.current ?? resolveDropUploadTarget(payload.position.x, payload.position.y).targetDir;
        clearDragState();
        if (inside && payload.paths.length > 0) {
          void transfers.upload(payload.paths, targetPath);
        }
      }
    }).then((unsubscribe) => {
      if (disposed) {
        unsubscribe();
        return;
      }
      unlisten = unsubscribe;
    });
    window.addEventListener("blur", clearDragState);
    window.addEventListener("dragend", clearDragState);
    window.addEventListener("drop", clearDragState);
    document.addEventListener("visibilitychange", clearDragState);

    return () => {
      disposed = true;
      clearDragState();
      if (suppressOpenAfterDragTimerRef.current !== null) {
        window.clearTimeout(suppressOpenAfterDragTimerRef.current);
        suppressOpenAfterDragTimerRef.current = null;
      }
      window.removeEventListener("blur", clearDragState);
      window.removeEventListener("dragend", clearDragState);
      window.removeEventListener("drop", clearDragState);
      document.removeEventListener("visibilitychange", clearDragState);
      unlisten?.();
    };
  }, [connection, path, shouldLoadFiles]);

  useEffect(() => {
    // A real connection switch is restored by the effect below. Avoid loading
    // the previous host's path during the render in which the connection changes.
    if (connectionTransitioning) {
      return;
    }
    if (shouldLoadFiles) {
      if (openPathRequest) {
        if (startedOpenPathRequestRef.current === openPathRequest.id) return;
        startedOpenPathRequestRef.current = openPathRequest.id;
        const nextPath = openPathRequest.path;
        setManualLoadEnabled(true);
        setPathInput(nextPath);
        void loadFiles(nextPath).finally(() => {
          onOpenPathRequestHandledRef.current?.(openPathRequest.id);
        });
        return;
      }
      if (loaded || loading || readError?.scope === "folder") {
        return;
      }
      void loadFiles(path || rootPath);
    } else {
      fileLoadGenerationRef.current += 1;
      fileTreeGenerationRef.current += 1;
      startedOpenPathRequestRef.current = undefined;
      setRead(undefined);
      setReadError(null);
      setFiles([]);
      setExpandedRowKeys([]);
      setSelectedPaths([]);
      setLastSelectedPath(null);
      setLoaded(false);
    }
  }, [connectionKey, connectionTransitioning, loadFiles, loaded, loading, openPathRequest?.id, path, readError?.scope, rootPath, shouldLoadFiles]);

  useEffect(() => {
    if (!openPathRequest || !canUseFiles) {
      return;
    }
    setManualLoadEnabled(true);
  }, [canUseFiles, openPathRequest]);

  useLayoutEffect(() => {
    if (!connectionTransitioning) {
      return;
    }
    fileLoadGenerationRef.current += 1;
    fileTreeGenerationRef.current += 1;
    startedOpenPathRequestRef.current = undefined;
    setRead(undefined);
    setReadError(null);
    lastConnectionKeyRef.current = connectionKey;
    const restored = connectionSnapshot(connection, connectionKey, stateSnapshot);
    const restoredPath = restored?.path || rootPath;
    setPath(restoredPath);
    setPathInput(restoredPath);
    setFiles([]);
    setExpandedRowKeys([]);
    setSelectedPaths([]);
    setLastSelectedPath(null);
    setManualLoadEnabled(restored?.manualLoadEnabled ?? false);
    setBackPaths([]);
    setForwardPaths([]);
    setLoaded(false);
  }, [connection, connectionKey, connectionTransitioning, rootPath, stateSnapshot]);

  useEffect(() => {
    function handleShortcut(event: KeyboardEvent) {
      if (!shouldHandleFileShortcut(event, managerRef.current)) {
        return;
      }

      const key = event.key.toLowerCase();
      if (key === "delete" && selectedFiles.length > 0) {
        event.preventDefault();
        confirmDeleteFiles(selectedFiles);
        return;
      }
      if (!(event.ctrlKey || event.metaKey) || !["c", "x", "v"].includes(key)) {
        return;
      }

      event.preventDefault();
      if (key === "c") {
        copyFilesToRemoteClipboard(selectedFiles, "copy");
      } else if (key === "x") {
        copyFilesToRemoteClipboard(selectedFiles, "cut");
      } else {
        void pasteRemoteClipboard(path);
      }
    }

    window.addEventListener("keydown", handleShortcut, true);
    return () => window.removeEventListener("keydown", handleShortcut, true);
  }, [path, remoteClipboard, selectedFiles]);

  useEffect(() => {
    if (!contextMenu && !actionPanel) {
      return;
    }

    function closeOnPointerDown(event: PointerEvent) {
      const target = event.target;
      if (
        target instanceof Element &&
        (target.closest(".ant-dropdown") || target.closest(".file-action-panel"))
      ) {
        return;
      }

      closeFloatingActions();
    }

    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        closeFloatingActions();
      }
    }

    window.addEventListener("pointerdown", closeOnPointerDown, true);
    window.addEventListener("keydown", closeOnEscape, true);
    return () => {
      window.removeEventListener("pointerdown", closeOnPointerDown, true);
      window.removeEventListener("keydown", closeOnEscape, true);
    };
  }, [actionPanel, closeFloatingActions, contextMenu]);

  async function toggleFolder(file: RemoteFileNode) {
    if (file.kind !== "directory") {
      return;
    }

    const isExpanded = expandedRowKeys.includes(file.path);
    if (isExpanded) {
      setExpandedRowKeys((keys) => keys.filter((key) => key !== file.path));
      return;
    }

    setExpandedRowKeys((keys) => [...keys, file.path]);
    if (file.childNodes || !connection) {
      return;
    }

    await refreshDirectoryNode(file.path);
  }

  async function openEntry(file: RemoteFileNode) {
    if (file.kind === "directory") {
      await toggleFolder(file);
      return;
    }

    onOpenFile?.(file);
  }

  async function openFromMenu(file: RemoteFileNode) {
    if (file.kind === "directory") {
      await loadFiles(file.path);
      return;
    }

    onOpenFile?.(file);
  }

  async function uploadFile() {
    if (!connection) {
      return;
    }

    const selected = await open({ multiple: true, directory: false, title: tr("选择上传文件") });
    const localPaths = Array.isArray(selected) ? selected : selected ? [selected] : [];
    if (localPaths.length === 0) {
      return;
    }

    await transfers.upload(localPaths, path);
  }

  const transfers = fileTransferActions({
    connection, createTasks: onCreateTransferTasks, updateTask: onUpdateTransferTask, message,
    afterUpload: refreshDirectory,
  });

  function downloadFile(file: RemoteFileEntry) {
    return transfers.chooseDownload([file]);
  }

  function downloadSelectedFiles() {
    return transfers.chooseDownload(selectedFiles);
  }

  async function pasteRemoteClipboard(targetDir: string) {
    if (await paste(targetDir, refreshAffectedDirectories) && remoteClipboard?.mode === "cut") {
      setSelectedPaths([]);
      setLastSelectedPath(null);
    }
  }

  async function loadPathInput() {
    await loadFiles(pathInput.trim() || ".");
  }

  function openActionPanel(type: FileActionType, file: RemoteFileNode) {
    const position = clampFloatingPanelPosition(contextMenu?.x ?? 0, contextMenu?.y ?? 0);

    setHoverInfo(null);
    setActionValue(remoteFileActionInitialValue(type, file));
    setActionPanel({
      type,
      file,
      x: position.x,
      y: position.y,
    });
    closeContextMenu();
  }

  function selectFile(file: VisibleRemoteFileNode, event: MouseEvent) {
    setHoverInfo(null);
    if (event.detail > 1) {
      return;
    }
    const next = clickSelection(
      visibleFiles,
      selectedPaths,
      lastSelectedPath,
      file.path,
      event,
    );
    setSelectedPaths(next.selectedPaths);
    setLastSelectedPath(next.lastSelectedPath);
  }

  function openRowContextMenu(file: VisibleRemoteFileNode, x: number, y: number) {
    const isSelectionContext = selectedPaths.includes(file.path) && selectedFiles.length > 1;
    if (!selectedPaths.includes(file.path)) {
      setSelectedPaths([file.path]);
      setLastSelectedPath(file.path);
    }
    setHoverInfo(null);
    setActionPanel(null);
    setContextMenu({
      file,
      x,
      y,
      mode: isSelectionContext ? "selection" : "single",
    });
  }

  function selectedContextFiles(file: RemoteFileNode) {
    if (selectedPaths.includes(file.path) && selectedFiles.length > 1) {
      return selectedFiles;
    }
    return [file];
  }

  function batchMenuItems(filesForMenu: RemoteFileEntry[]) {
    return remoteFileMenuItems({
      onDownload: () => void downloadSelectedFiles(),
      onCopy: () => copyFilesToRemoteClipboard(filesForMenu, "copy"),
      onCut: () => copyFilesToRemoteClipboard(filesForMenu, "cut"),
      onPaste: () => void pasteRemoteClipboard(path),
      canPaste: Boolean(remoteClipboard),
      onCopyPath: () =>
        void copyTextToClipboard(filesForMenu.map((file) => file.path).join("\n")),
      onCopyName: () =>
        void copyTextToClipboard(filesForMenu.map((file) => file.name).join("\n")),
      onDelete: () => confirmDeleteFiles(filesForMenu),
    }, filesForMenu.length);
  }

  function removeDeletedFilesFromView(filesToRemove: RemoteFileEntry[]) {
    if (filesToRemove.length === 0) {
      return;
    }
    setFiles((items) => removeFileNodes(items, filesToRemove.map((file) => file.path)));
    setExpandedRowKeys((keys) =>
      keys.filter((key) => !filesToRemove.some((file) => isRemotePathAffectedByFile(file, key))),
    );
    setSelectedPaths((keys) =>
      keys.filter((key) => !filesToRemove.some((file) => isRemotePathAffectedByFile(file, key))),
    );
    setLastSelectedPath((current) =>
      current && filesToRemove.some((file) => isRemotePathAffectedByFile(file, current))
        ? null
        : current,
    );
  }

  function confirmDeleteFiles(filesToDelete: RemoteFileEntry[]) {
    if (!connection || filesToDelete.length === 0) {
      return;
    }

    modal.confirm({
      title: tr("删除 {0} 项？", filesToDelete.length),
      content: deleteConfirmationContent(filesToDelete),
      okText: tr("删除"),
      okButtonProps: { danger: true },
      cancelText: tr("取消"),
      onOk: async () => {
        const deleted: RemoteFileEntry[] = [];
        try {
          for (const file of filesToDelete) {
            await runRemoteFileAction({ connection, type: "delete", file, value: "" });
            deleted.push(file);
          }
          message.success(tr("已删除"));
        } catch (error) {
          message.error(localizeMessage(errorText(error)));
        } finally {
          if (deleted.length > 0) {
            removeDeletedFilesFromView(deleted);
            await refreshAffectedDirectories(deleted.map((file) => parentRemotePath(file.path)));
          }
        }
      },
    });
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
        removeDeletedFilesFromView([actionPanel.file]);
      }
      await refreshDirectory(remoteFileActionRefreshPath(actionPanel.type, actionPanel.file));
    } catch (error) {
      message.error(localizeMessage(errorText(error)));
    }
  }

  function menuItems(context: ContextMenuState) {
    const file = context.file;
    return remoteFileMenuItems({
      onOpen: () => void openFromMenu(file),
      onOpenTerminal: () => onOpenTerminal?.(terminalPathFor(file)),
      onCreateFolder: () => openActionPanel("createFolder", file),
      onCreateFile: () => openActionPanel("createFile", file),
      onProperties: () => openProperties(file, context),
      onChmod: () => openProperties(file, context, "permissions"),
      onDownload: () => void downloadFile(file),
      onCopy: () => copyFilesToRemoteClipboard([file], "copy"),
      onCut: () => copyFilesToRemoteClipboard([file], "cut"),
      onPaste: () =>
        void pasteRemoteClipboard(file.kind === "directory" ? file.path : parentRemotePath(file.path)),
      canPaste: Boolean(remoteClipboard),
      onCopyPath: () => void copyTextToClipboard(file.path),
      onCopyName: () => void copyTextToClipboard(file.name),
      onRename: () => openActionPanel("rename", file),
      onDelete: () => confirmDeleteFiles([file]),
    });
  }

  function contextMenuItems() {
    if (!contextMenu) {
      return [];
    }
    if (contextMenu.mode === "selection") {
      return batchMenuItems(selectedContextFiles(contextMenu.file));
    }
    return menuItems(contextMenu);
  }

  function isPointInsideFileManager(x: number, y: number) {
    return isPointInsideElement(managerRef.current, x, y);
  }

  function resolveDropUploadTarget(x: number, y: number): DropUploadTarget {
    const direct = pathFromDragPoint(
      managerRef.current,
      "[data-remote-file-path]",
      "remoteFilePath",
      x,
      y,
    );
    const file = direct ? visibleFilesRef.current.find((item) => item.path === direct) : undefined;
    return dropUploadTargetFromEntry(file, path);
  }

  async function quickDownloadToDownloads(file: RemoteFileEntry) {
    if (!connection || file.kind === "other") {
      return;
    }

    await transfers.quickDownload(file);
  }

  const columns = [
    {
      title: "",
      dataIndex: "name",
      render: (_: string, file: VisibleRemoteFileNode) => (
        <div className="file-row-content" style={{ paddingLeft: file.depth * 18 }}>
          {file.kind === "directory" ? (
            <button
              className="file-expand-button"
              onClick={(event) => {
                event.stopPropagation();
                void toggleFolder(file);
              }}
              aria-label={expandedRowKeys.includes(file.path) ? tr("收起文件夹") : tr("展开文件夹")}
            >
              {file.loadingChildren ? (
                <LoadingIcon />
              ) : expandedRowKeys.includes(file.path) ? (
                <ChevronDown size={14} />
              ) : (
                <ChevronRight size={14} />
              )}
            </button>
          ) : (
            <span className="file-expand-spacer" />
          )}
          <button
            className="file-name-cell"
            onClick={(event) => {
              event.stopPropagation();
              selectFile(file, event);
            }}
            onDoubleClick={(event) => {
              event.stopPropagation();
              if (suppressOpenAfterDragRef.current) {
                event.preventDefault();
                return;
              }
              void openEntry(file);
            }}
          >
            <FileTypeIcon
              file={file}
              open={expandedRowKeys.includes(file.path)}
              loading={file.loadingChildren || read?.path === file.path}
            />
            <span>{file.name}</span>
          </button>
        </div>
      ),
    },
  ];

  if (!canUseFiles) {
    return connectionNotice ?? <PanelEmpty>{tr("SSH 未连接")}</PanelEmpty>;
  }

  if (!shouldLoadFiles) {
    return (
      <section className="workspace-panel workspace-panel-framed file-manager-empty">
        <Space direction="vertical" align="center">
          <Typography.Text type="secondary">{tr("文件管理器未加载。")}</Typography.Text>
          <Button type="primary" onClick={() => setManualLoadEnabled(true)}>
            {tr("加载文件管理器")}
          </Button>
        </Space>
      </section>
    );
  }

  return (
    <section
      ref={managerRef}
      className="workspace-panel workspace-panel-framed file-manager"
      tabIndex={0}
      onContextMenu={(event) => {
        const target = event.target;
        if (
          target instanceof Element &&
          (!event.currentTarget.contains(target) || target.closest(".ant-table-row, .file-toolbar, .file-manager-directory-error"))
        ) {
          return;
        }

        event.preventDefault();
        setHoverInfo(null);
        setActionPanel(null);
        setContextMenu({
          file: currentDirectoryNode(path),
          x: event.clientX,
          y: event.clientY,
          mode: "single",
        });
      }}
    >
      <RemoteFileToolbar
        pathInput={pathInput}
        onPathInputChange={setPathInput}
        onLoadPath={() => void loadPathInput()}
        onLoadParent={() => void loadFiles(parentRemotePath(!loaded && readError?.scope === "folder" ? readError.path : path))}
        onBack={() => void navigateBack()}
        onForward={() => void navigateForward()}
        canBack={backPaths.length > 0}
        canForward={forwardPaths.length > 0}
        refreshing={loaded && loading}
        onRefresh={() => void refreshCurrentTree(!loaded && readError?.scope === "folder" ? readError.path : path)}
        onUpload={() => void uploadFile()}
        extraActions={extraToolbarActions}
      />

      {readError && (
        <div className="file-manager-directory-error">
          <PanelDataError
            loaded={loaded}
            title={localizeMessage(readError.title)}
            stopped={readError.stopped}
            error={(
              <>
                <div>{readError.path}</div>
                {readError.detail && <div>{appErrorMessage(readError.detail)}</div>}
              </>
            )}
            onRetry={() => void retryDirectoryRead(readError)}
          />
        </div>
      )}

      {loaded && read && <LoadingStatus delayed label={tr("正在读取目录")} startedAt={read.startedAt} stopWaiting={stopWaiting} />}
      <div ref={tableScrollRef} className="file-manager-table-viewport">
        {!loaded && !readError && <PanelLoading label={tr("正在读取目录")} layout="list"
          startedAt={read?.startedAt} stopWaiting={read && stopWaiting} />}
        {loaded && <Table<VisibleRemoteFileNode>
          rowKey="path"
          size="small"
          columns={columns}
          dataSource={visibleFiles}
          locale={{ emptyText: !readError ? <PanelEmpty>{tr("此目录为空")}</PanelEmpty> : null }}
          virtual
          scroll={{ y: tableScrollY }}
          rowClassName={(file) =>
            [
              selectedPaths.includes(file.path) ? "file-row-selected" : "",
              dropRowPath === file.path ? "file-row-drop-target" : "",
            ].filter(Boolean).join(" ")
          }
          onRow={(file) => ({
            "data-remote-file-path": file.path,
            draggable: true,
            onDragStart: (event) => {
              suppressOpenAfterDragRef.current = true;
              remoteDragActiveRef.current = true;
              clearFileHover();
              setDropUploadTarget(null);
              dropUploadTargetRef.current = null;
              startRemoteFileDrag(event, file.path, selectedFiles);
            },
            onDragEnd: (event) => {
              remoteDragActiveRef.current = false;
              if (suppressOpenAfterDragTimerRef.current !== null) {
                window.clearTimeout(suppressOpenAfterDragTimerRef.current);
              }
              suppressOpenAfterDragTimerRef.current = window.setTimeout(() => {
                suppressOpenAfterDragRef.current = false;
                suppressOpenAfterDragTimerRef.current = null;
              }, 250);
              setDropUploadTarget(null);
              dropUploadTargetRef.current = null;
              finishRemoteFileDrag(event, managerRef.current, () => void quickDownloadToDownloads(file));
            },
            onClick: (event) => {
              selectFile(file, event);
            },
            onMouseEnter: (event) => {
              if (hoverFrameRef.current !== null) {
                window.cancelAnimationFrame(hoverFrameRef.current);
                hoverFrameRef.current = null;
              }
              setHoverInfo({ file, x: event.clientX, y: event.clientY });
            },
            onMouseMove: (event) => {
              if (hoverFrameRef.current !== null) {
                return;
              }
              hoverFrameRef.current = window.requestAnimationFrame(() => {
                hoverFrameRef.current = null;
                setHoverInfo({ file, x: event.clientX, y: event.clientY });
              });
            },
            onMouseLeave: clearFileHover,
            onContextMenu: (event) => {
              event.preventDefault();
              event.stopPropagation();
              openRowContextMenu(file, event.clientX, event.clientY);
            },
          })}
          pagination={false}
          showHeader={false}
        />}
      </div>

      <Dropdown
        open={Boolean(contextMenu)}
        trigger={[]}
        autoAdjustOverflow
        getPopupContainer={() => document.body}
        overlayClassName="remote-file-context-menu"
        menu={{
          items: contextMenuItems(),
          onClick: closeContextMenu,
        }}
        onOpenChange={(open) => {
          if (!open) {
            closeContextMenu();
          }
        }}
      >
        <span
          className="file-context-anchor"
          style={contextMenu ? { left: contextMenu.x, top: contextMenu.y } : undefined}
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

      {workspaceActive && hoverInfo ? (
        <FileInfoTooltip
          file={hoverInfo.file}
          x={hoverInfo.x}
          y={hoverInfo.y}
        />
      ) : null}
    </section>
  );
}

function shouldHandleFileShortcut(event: KeyboardEvent, manager: HTMLElement | null) {
  if (!manager) {
    return false;
  }
  const target = event.target;
  if (!(target instanceof Element) || !manager.contains(target)) {
    return false;
  }
  if (target.closest("input, textarea, [contenteditable='true']")) {
    return false;
  }
  return true;
}
