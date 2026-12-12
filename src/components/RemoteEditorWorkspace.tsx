import { lazy, Suspense, useEffect, useRef, useState, type MouseEvent } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  Button,
  Dropdown,
  Tooltip,
  Typography,
} from "antd";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Circle,
  Loader2,
  RefreshCw,
  X,
} from "lucide-react";
import { languageForFile } from "../editor/languages";
import type { ConnectionPayload, RemoteEditorAfterSave, RemoteFileEntry } from "../types";
import {
  dropUploadTargetFromEntry,
  isPointInsideElement,
  pathFromDragPoint,
  visibleDropRowPath,
  type DropUploadTarget,
} from "../utils/dragDrop";
import { remoteFileActionInitialValue } from "../utils/remoteFileActions";
import { finishRemoteFileDrag, startRemoteFileDrag } from "../utils/remoteFileDrag";
import { parentRemotePath } from "../utils/remoteFiles";
import {
  clampFloatingPanelPosition,
  type RemoteFileNode,
  type VisibleRemoteFileNode,
} from "../utils/remoteFileTree";
import { FileTypeIcon } from "./FileTypeIcon";
import {
  RemoteFileActionPanel,
  type FileActionPanelState,
  type FileActionType,
} from "./RemoteFileActionPanel";
import { remoteFileMenuItems } from "./RemoteFileContextMenuItems";
import { useRemoteFileProperties } from "./RemoteFileProperties";
import { clickSelection } from "../utils/selection";
import { copyTextToClipboard } from "../utils/clipboard";

const RemoteFileEditor = lazy(() =>
  import("./RemoteFileEditor").then((module) => ({ default: module.RemoteFileEditor })),
);

export type RemoteEditorFile = {
  file: RemoteFileEntry;
  content: string;
  savedContent: string;
  saving: boolean;
  problemCount: number;
  state: "ready" | "loading" | "blocked" | "large-confirm";
  canForceRead?: boolean;
  forceReadAfterConfirm?: boolean;
  readOnly?: boolean;
  notice?: string;
  detail?: string;
  afterSave?: RemoteEditorAfterSave;
};

type RemoteEditorWorkspaceProps = {
  connection?: ConnectionPayload;
  files: RemoteEditorFile[];
  activePath: string;
  folderPath: string;
  folderFiles: VisibleRemoteFileNode[];
  expandedFolderPaths: string[];
  onActiveChange: (path: string) => void;
  onChange: (path: string, content: string) => void;
  onClose: (path: string) => void;
  onContinueLargeFile: (path: string) => void;
  onForceRead: (path: string) => void;
  onDownloadFile: (file: RemoteFileEntry) => void;
  onFileAction: (
    type: FileActionType,
    file: RemoteFileEntry,
    value: string,
  ) => void;
  onOpenFile: (file: RemoteFileEntry) => void;
  onOpenTerminal: (file: RemoteFileEntry) => void;
  onQuickDownloadFile: (file: RemoteFileEntry) => void;
  onRefreshFolder: () => void;
  onEnterFolder: (file: RemoteFileNode) => void;
  onToggleFolder: (file: RemoteFileNode) => void;
  onUploadLocalPaths: (paths: string[], targetDir: string) => void;
  onProblemsChange: (path: string, count: number) => void;
  onSave: (path: string) => void;
};

export function RemoteEditorWorkspace({
  connection,
  files,
  activePath,
  folderPath,
  folderFiles,
  expandedFolderPaths,
  onActiveChange,
  onChange,
  onClose,
  onContinueLargeFile,
  onForceRead,
  onDownloadFile,
  onFileAction,
  onOpenFile,
  onOpenTerminal,
  onQuickDownloadFile,
  onRefreshFolder,
  onEnterFolder,
  onToggleFolder,
  onUploadLocalPaths,
  onProblemsChange,
  onSave,
}: RemoteEditorWorkspaceProps) {
  const { openProperties, propertiesPopover } = useRemoteFileProperties(connection, onRefreshFolder);
  const workspaceRef = useRef<HTMLElement | null>(null);
  const dragClearTimerRef = useRef<number | null>(null);
  const dropUploadTargetRef = useRef<string | null>(null);
  const remoteDragActiveRef = useRef(false);
  const [actionPanel, setActionPanel] = useState<FileActionPanelState | null>(
    null,
  );
  const [actionValue, setActionValue] = useState("");
  const [contextPoint, setContextPoint] = useState({ x: 0, y: 0 });
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [lastSelectedPath, setLastSelectedPath] = useState<string | null>(null);
  const [dropUploadTarget, setDropUploadTarget] =
    useState<DropUploadTarget | null>(null);
  const activeFile =
    files.find((item) => item.file.path === activePath) ?? files[0];
  const currentFolder =
    folderPath || commonParent(files.map((item) => item.file.path));
  const selectedFiles = folderFiles.filter((file) =>
    selectedPaths.includes(file.path),
  );

  useEffect(() => {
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
    void getCurrentWindow()
      .onDragDropEvent((event) => {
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
          const inside = isPointInsideWorkspace(
            payload.position.x,
            payload.position.y,
          );
          if (inside) {
            updateDropTarget(payload.position.x, payload.position.y);
            resetDragTimer();
          } else {
            clearDragState();
          }
          return;
        }
        if (payload.type === "drop") {
          const inside = isPointInsideWorkspace(
            payload.position.x,
            payload.position.y,
          );
          const targetPath =
            dropUploadTargetRef.current ??
            resolveDropUploadTarget(payload.position.x, payload.position.y)
              .targetDir;
          clearDragState();
          if (inside && payload.paths.length > 0) {
            onUploadLocalPaths(payload.paths, targetPath);
          }
        }
      })
      .then((unsubscribe) => {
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
      window.removeEventListener("blur", clearDragState);
      window.removeEventListener("dragend", clearDragState);
      window.removeEventListener("drop", clearDragState);
      document.removeEventListener("visibilitychange", clearDragState);
      unlisten?.();
    };
  }, [currentFolder, folderFiles, onUploadLocalPaths]);

  function openEntryFromMenu(file: RemoteFileNode) {
    if (file.kind === "directory") {
      onEnterFolder(file);
      return;
    }
    onOpenFile(file);
  }

  function openActionPanel(type: FileActionType, file: RemoteFileNode) {
    const position = clampFloatingPanelPosition(contextPoint.x, contextPoint.y);
    setActionValue(remoteFileActionInitialValue(type, file));
    setActionPanel({ type, file, x: position.x, y: position.y });
  }

  function contextMenuItems(file: VisibleRemoteFileNode) {
    if (selectedPaths.includes(file.path) && selectedFiles.length > 1) {
      return remoteFileMenuItems({
        onDownload: () => selectedFiles.forEach((item) => onDownloadFile(item)),
        onCopyPath: () =>
          void copyTextToClipboard(
            selectedFiles.map((item) => item.path).join("\n"),
          ),
        onCopyName: () =>
          void copyTextToClipboard(
            selectedFiles.map((item) => item.name).join("\n"),
          ),
        onDelete: () =>
          selectedFiles.forEach((item) => onFileAction("delete", item, "")),
      }, selectedFiles.length);
    }

    return remoteFileMenuItems({
      onOpen: () => openEntryFromMenu(file),
      onOpenTerminal: () => onOpenTerminal(file),
      onCreateFolder: () => openActionPanel("createFolder", file),
      onCreateFile: () => openActionPanel("createFile", file),
      onProperties: () => openProperties(file, contextPoint),
      onChmod: () => openProperties(file, contextPoint, "permissions"),
      onDownload: () => onDownloadFile(file),
      onCopyPath: () => void copyTextToClipboard(file.path),
      onCopyName: () => void copyTextToClipboard(file.name),
      onRename: () => openActionPanel("rename", file),
      onDelete: () => openActionPanel("delete", file),
    });
  }

  function submitActionPanel() {
    if (!actionPanel) {
      return;
    }
    onFileAction(actionPanel.type, actionPanel.file, actionValue);
    setActionPanel(null);
  }

  function selectFolderFile(file: VisibleRemoteFileNode, event: MouseEvent) {
    const next = clickSelection(
      folderFiles,
      selectedPaths,
      lastSelectedPath,
      file.path,
      event,
    );
    setSelectedPaths(next.selectedPaths);
    setLastSelectedPath(next.lastSelectedPath);
  }

  function handleFolderFileClick(
    file: VisibleRemoteFileNode,
    event: MouseEvent,
  ) {
    if (event.shiftKey || event.ctrlKey || event.metaKey) {
      selectFolderFile(file, event);
      return;
    }

    setSelectedPaths([file.path]);
    setLastSelectedPath(file.path);
    if (file.kind === "file" || file.kind === "symlink") {
      onOpenFile(file);
    }
  }

  function handleFolderFileDoubleClick(
    file: VisibleRemoteFileNode,
    event: { preventDefault: () => void },
  ) {
    event.preventDefault();
    if (file.kind === "directory") {
      onToggleFolder(file);
    }
  }

  function isPointInsideWorkspace(x: number, y: number) {
    return isPointInsideElement(workspaceRef.current, x, y);
  }

  function resolveDropUploadTarget(x: number, y: number): DropUploadTarget {
    const path = pathFromDragPoint(
      workspaceRef.current,
      "[data-editor-file-path]",
      "editorFilePath",
      x,
      y,
    );
    const file = path
      ? folderFiles.find((item) => item.path === path)
      : undefined;
    return dropUploadTargetFromEntry(file, currentFolder);
  }

  const dropRowPath = visibleDropRowPath(dropUploadTarget, folderFiles);

  return (
    <section ref={workspaceRef} className="remote-editor-workspace">
      <aside className="remote-editor-sidebar">
        <div className="remote-editor-sidebar-title">资源管理器</div>
        <div className="remote-editor-sidebar-section">打开的编辑器</div>
        <div className="remote-editor-open-list">
          {files.map((item) => (
            <button
              key={item.file.path}
              className={`remote-editor-open-item ${item.file.path === activeFile.file.path ? "is-active" : ""}`}
              onClick={() => onActiveChange(item.file.path)}
            >
              <FileTypeIcon file={{ kind: "file", name: item.file.name }} />
              <span className={item.problemCount > 0 ? "is-error" : undefined}>
                {item.file.name}
              </span>
              {item.problemCount > 0 ? (
                <span className="remote-editor-problem-badge">
                  {item.problemCount}
                </span>
              ) : null}
              {item.content !== item.savedContent && item.state === "ready" ? (
                <Circle size={8} fill="currentColor" />
              ) : null}
            </button>
          ))}
        </div>
        <div className="remote-editor-sidebar-section remote-editor-folder-heading">
          <span>远程目录</span>
          <Tooltip title="刷新">
            <button
              className="remote-editor-refresh-button"
              type="button"
              onClick={onRefreshFolder}
              aria-label="刷新远程目录"
            >
              <RefreshCw size={13} />
            </button>
          </Tooltip>
        </div>
        <Typography.Text className="remote-editor-root" ellipsis>
          {currentFolder}
        </Typography.Text>
        <div className="remote-editor-folder-list">
          {folderFiles.length > 0 ? (
            folderFiles.map((file) => {
              const isActive = file.path === activeFile.file.path;
              return (
                <Dropdown
                  key={file.path}
                  trigger={["contextMenu"]}
                  autoAdjustOverflow
                  getPopupContainer={() => document.body}
                  overlayClassName="remote-file-context-menu"
                  menu={{ items: contextMenuItems(file) }}
                >
                  <div
                    className={`remote-editor-folder-item ${isActive ? "is-active" : ""} ${selectedPaths.includes(file.path) ? "is-selected" : ""} ${dropRowPath === file.path ? "is-drop-target" : ""}`}
                    style={{ paddingLeft: 18 + file.depth * 16 }}
                    data-editor-file-path={file.path}
                    role="treeitem"
                    tabIndex={0}
                    aria-expanded={
                      file.kind === "directory"
                        ? expandedFolderPaths.includes(file.path)
                        : undefined
                    }
                    onContextMenu={(event) => {
                      setContextPoint({ x: event.clientX, y: event.clientY });
                    }}
                    onClick={(event) => handleFolderFileClick(file, event)}
                    onDoubleClick={(event) =>
                      handleFolderFileDoubleClick(file, event)
                    }
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        if (file.kind === "directory") {
                          onToggleFolder(file);
                        } else if (
                          file.kind === "file" ||
                          file.kind === "symlink"
                        ) {
                          onOpenFile(file);
                        }
                      }
                    }}
                    draggable
                    onDragStart={(event) => {
                      remoteDragActiveRef.current = true;
                      setDropUploadTarget(null);
                      dropUploadTargetRef.current = null;
                      startRemoteFileDrag(event, file.path, selectedFiles);
                    }}
                    onDragEnd={(event) => {
                      remoteDragActiveRef.current = false;
                      setDropUploadTarget(null);
                      dropUploadTargetRef.current = null;
                      finishRemoteFileDrag(event, workspaceRef.current, () => onQuickDownloadFile(file));
                    }}
                  >
                    {file.kind === "directory" ? (
                      <button
                        type="button"
                        className="remote-editor-tree-toggle"
                        aria-label={
                          expandedFolderPaths.includes(file.path)
                            ? "收起文件夹"
                            : "展开文件夹"
                        }
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          onToggleFolder(file);
                        }}
                      >
                        {file.loadingChildren ? (
                          <Loader2 size={13} className="file-loading-icon" />
                        ) : expandedFolderPaths.includes(file.path) ? (
                          <ChevronDown size={13} />
                        ) : (
                          <ChevronRight size={13} />
                        )}
                      </button>
                    ) : (
                      <span className="remote-editor-tree-spacer" />
                    )}
                    <FileTypeIcon
                      file={file}
                      open={expandedFolderPaths.includes(file.path)}
                    />
                    <span>{file.name}</span>
                  </div>
                </Dropdown>
              );
            })
          ) : (
            <div className="remote-editor-empty">暂无文件</div>
          )}
        </div>
      </aside>

      <div className="remote-editor-main">
        <div className="remote-editor-tabs-bar">
          <div className="remote-editor-tabs">
            {files.map((item) => {
              const dirty = item.content !== item.savedContent;
              const active = item.file.path === activeFile.file.path;
              return (
                <button
                  key={item.file.path}
                  className={`remote-editor-tab ${active ? "is-active" : ""}`}
                  onClick={() => onActiveChange(item.file.path)}
                >
                  <FileTypeIcon file={{ kind: "file", name: item.file.name }} />
                  <span
                    className={item.problemCount > 0 ? "is-error" : undefined}
                  >
                    {item.file.name}
                  </span>
                  {item.problemCount > 0 ? (
                    <span className="remote-editor-problem-badge">
                      {item.problemCount}
                    </span>
                  ) : null}
                  {dirty && item.state === "ready" ? (
                    <Circle size={8} fill="currentColor" />
                  ) : null}
                  <Tooltip title="关闭">
                    <span
                      className="remote-editor-tab-close"
                      role="button"
                      tabIndex={0}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                      }}
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        onClose(item.file.path);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          event.stopPropagation();
                          onClose(item.file.path);
                        }
                      }}
                    >
                      <X size={13} />
                    </span>
                  </Tooltip>
                </button>
              );
            })}
          </div>
        </div>

        <div className="remote-editor-breadcrumb">
          <Typography.Text ellipsis>{activeFile.file.path}</Typography.Text>
          <span>
            {activeFile.state === "ready"
              ? `${languageForFile(activeFile.file.path, activeFile.content)}${
                  activeFile.readOnly ? " · 只读" : ""
                }${activeFile.saving ? " · 保存中" : ""}`
              : statusLabel(activeFile)}
          </span>
        </div>

        <div className="remote-editor-body">
          {activeFile.state === "ready" ? (
            <Suspense fallback={<RemoteEditorLoading />}>
              <RemoteFileEditor
                key={activeFile.file.path}
                file={activeFile.file}
                content={activeFile.content}
                readOnly={Boolean(activeFile.readOnly)}
                onChange={(content) => onChange(activeFile.file.path, content)}
                onProblemsChange={(count) =>
                  onProblemsChange(activeFile.file.path, count)
                }
                onSave={() => onSave(activeFile.file.path)}
              />
            </Suspense>
          ) : (
            <RemoteEditorNotice
              file={activeFile}
              onContinue={() => onContinueLargeFile(activeFile.file.path)}
              onForceRead={() => onForceRead(activeFile.file.path)}
            />
          )}
        </div>
      </div>
      {propertiesPopover}
      {actionPanel ? (
        <RemoteFileActionPanel
          panel={actionPanel}
          value={actionValue}
          onValueChange={setActionValue}
          onCancel={() => setActionPanel(null)}
          onSubmit={submitActionPanel}
        />
      ) : null}
    </section>
  );
}

function RemoteEditorLoading() {
  return (
    <div className="remote-editor-notice">
      <Loader2 size={42} className="file-loading-icon" />
      <div className="remote-editor-notice-title">正在加载编辑器</div>
    </div>
  );
}

function RemoteEditorNotice({
  file,
  onContinue,
  onForceRead,
}: {
  file: RemoteEditorFile;
  onContinue: () => void;
  onForceRead: () => void;
}) {
  if (file.state === "loading") {
    return (
      <div className="remote-editor-notice">
        <Loader2 size={42} className="file-loading-icon" />
        <div className="remote-editor-notice-title">{file.notice}</div>
        {file.detail ? (
          <div className="remote-editor-notice-detail">{file.detail}</div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="remote-editor-notice">
      <AlertTriangle size={52} strokeWidth={1.8} />
      <div className="remote-editor-notice-title">{file.notice}</div>
      {file.detail ? (
        <div className="remote-editor-notice-detail">{file.detail}</div>
      ) : null}
      {file.state === "large-confirm" ? (
        <Button type="primary" onClick={onContinue}>
          仍然打开
        </Button>
      ) : null}
      {file.state === "blocked" && file.canForceRead ? (
        <Button type="primary" onClick={onForceRead}>
          强制按文本读取
        </Button>
      ) : null}
    </div>
  );
}

function statusLabel(file: RemoteEditorFile) {
  if (file.state === "loading") {
    return "加载中";
  }
  if (file.state === "large-confirm") {
    return "大文件";
  }
  return "不可编辑";
}

function commonParent(paths: string[]) {
  if (paths.length === 0) {
    return "/";
  }

  const firstParts = parentRemotePath(paths[0]).split("/").filter(Boolean);
  let end = firstParts.length;
  for (const path of paths.slice(1)) {
    const parts = parentRemotePath(path).split("/").filter(Boolean);
    end = firstDifferentIndex(firstParts, parts, end);
  }

  return `/${firstParts.slice(0, end).join("/")}` || "/";
}

function firstDifferentIndex(left: string[], right: string[], limit: number) {
  let index = 0;
  while (index < limit && left[index] === right[index]) {
    index += 1;
  }
  return index;
}
