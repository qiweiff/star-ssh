import { useEffect, useRef, useState } from "react";
import { registerWorkspaceShortcuts } from "../utils/workspaceShortcuts";
import { invoke } from "@tauri-apps/api/core";
import { App as AntApp, Button, Tooltip } from "antd";
import { ScopedModal as Modal, useScopedModal } from "../utils/tabScopedModal";
import { Edit3, Save } from "lucide-react";
import {
  RemoteEditorWorkspace,
  type RemoteEditorFile,
} from "./RemoteEditorWorkspace";
import type {
  ConnectionPayload,
  FileTransferTask,
  FileTransferTaskDraft,
  RemoteEditorAfterSave,
  RemoteEditorOpenRequest,
  RemoteFileEntry,
  RemoteFileList,
  RemoteFileTextContent,
  RemoteFileTextProbe,
} from "../types";
import {
  fileWriteErrorMessage,
  isFileWriteConflict,
  isRemotePathAffectedByFile,
  runRemoteFileAction,
} from "../utils/remoteFileActions";
import { fileTransferActions } from "../utils/fileTransferActions";
import {
  formatRemoteFileSize,
  isRemotePathInside,
  parentRemotePath,
  remotePathsEqual,
} from "../utils/remoteFiles";
import {
  flattenVisibleFiles,
  hydrateExpandedFileNodes,
  mergeFileNodes,
  replaceDirectoryListing,
  retainExistingExpandedPaths,
  sortedExpandedDirectoryPaths,
  terminalPathFor,
  toFileNodes,
  updateFileNode,
  type RemoteFileNode,
} from "../utils/remoteFileTree";
import type { FileActionType } from "./RemoteFileActionPanel";

const LARGE_EDITOR_FILE_BYTES = 5 * 1024 * 1024;
type EditorState = RemoteEditorFile["state"];
type EditorSelection = {
  path: string;
  directory?: { path: string; items?: RemoteFileEntry[] };
};

type WorkspaceFileEditorProps = {
  active: boolean;
  markDirtyEditor?: () => () => void;
  connected: boolean;
  connection?: ConnectionPayload;
  editorOpenRequest?: RemoteEditorOpenRequest;
  onEditorOpenRequestHandled: (id: number) => void;
  onCreateTransferTasks: (tasks: FileTransferTaskDraft[]) => string[];
  onUpdateTransferTask: (id: string, patch: Partial<FileTransferTask>) => void;
  onOpenTerminal: (path: string) => void;
};

export function WorkspaceFileEditor({
  active,
  markDirtyEditor,
  connected,
  connection,
  editorOpenRequest,
  onEditorOpenRequestHandled,
  onCreateTransferTasks,
  onUpdateTransferTask,
  onOpenTerminal,
}: WorkspaceFileEditorProps) {
  const { message } = AntApp.useApp();
  const modal = useScopedModal();
  const activeRef = useRef(active);
  activeRef.current = active;
  const editorContainerRef = useRef<HTMLDivElement | null>(null);
  const [editorFiles, setEditorFiles] = useState<RemoteEditorFile[]>([]);
  const hasUnsavedFiles = editorFiles.some((file) =>
    file.saving || (file.state === "ready" && file.content !== file.savedContent),
  );
  useEffect(() => {
    if (hasUnsavedFiles) return markDirtyEditor?.();
  }, [hasUnsavedFiles, markDirtyEditor]);
  const [editorVisible, setEditorVisible] = useState(false);
  const [editorSelection, setEditorSelection] = useState<EditorSelection | null>(
    null,
  );
  const [editorFolderPath, setEditorFolderPath] = useState("");
  const [pendingEditorFolderPath, setPendingEditorFolderPath] = useState<
    string | null
  >(null);
  const [editorFolderFiles, setEditorFolderFiles] = useState<RemoteFileNode[]>(
    [],
  );
  const [editorExpandedFolders, setEditorExpandedFolders] = useState<string[]>(
    [],
  );
  const editorLoadTokensRef = useRef(new Map<string, number>());
  const editorLoadSequenceRef = useRef(0);
  const handledEditorRequestIdRef = useRef<number | null>(null);
  const editorFilesRef = useRef<RemoteEditorFile[]>([]);
  const saveEditorRef = useRef<
    (path: string, expectedContent?: string) => Promise<void>
  >(async () => {});
  const activeEditorPathRef = useRef("");
  const editorFolderPathRef = useRef("");
  const editorFolderFilesRef = useRef<RemoteFileNode[]>([]);
  const editorExpandedFoldersRef = useRef<string[]>([]);
  const connectionKey = connection
    ? [
        connection.host,
        connection.port,
        connection.username,
        connection.authType,
      ].join("\u0000")
    : "";

  useEffect(() => {
    editorFilesRef.current = [];
    setEditorFiles([]);
    setEditorVisible(false);
    setEditorSelection(null);
    setEditorFolderPath("");
    setPendingEditorFolderPath(null);
    setEditorFolderFiles([]);
    setEditorExpandedFolders([]);
    editorLoadTokensRef.current.clear();
    handledEditorRequestIdRef.current = null;
    return () => {
      editorLoadTokensRef.current.clear();
    };
  }, [connectionKey]);

  editorFilesRef.current = editorFiles;
  editorFolderPathRef.current = editorFolderPath;
  editorFolderFilesRef.current = editorFolderFiles;
  editorExpandedFoldersRef.current = editorExpandedFolders;

  useEffect(() => {
    if (!editorOpenRequest) {
      return;
    }
    if (handledEditorRequestIdRef.current === editorOpenRequest.id) {
      return;
    }
    handledEditorRequestIdRef.current = editorOpenRequest.id;
    const { file, afterSave, sourceDirectory } = editorOpenRequest;
    void openEditor(file, afterSave, sourceDirectory ?? { path: parentRemotePath(file.path) });
    onEditorOpenRequestHandled(editorOpenRequest.id);
  }, [editorOpenRequest?.id, onEditorOpenRequestHandled]);

  async function openEditor(
    file: RemoteFileEntry,
    afterSave?: RemoteEditorAfterSave,
    directory?: EditorSelection["directory"],
  ) {
    if (!connection) {
      return;
    }

    setEditorVisible(true);
    setEditorSelection({ path: file.path, directory });
    if (editorFilesRef.current.some((item) => item.file.path === file.path)) {
      setEditorFiles((items) =>
        items.map((item) =>
          item.file.path === file.path ? { ...item, afterSave } : item,
        ),
      );
      return;
    }

    if (file.kind !== "file" && file.kind !== "symlink") {
      openBlockedEditor(
        file,
        "无法在文本编辑器中显示。",
        "只能编辑普通文件。",
        afterSave,
      );
      return;
    }

    const loadToken = nextEditorLoadToken(file.path);
    openLoadingEditor(file, afterSave);
    try {
      if (file.size > LARGE_EDITOR_FILE_BYTES) {
        const probe = await invoke<RemoteFileTextProbe>("file_probe_text", {
          request: { connection, path: file.path },
        });
        if (!isCurrentEditorLoad(file.path, loadToken)) {
          return;
        }
        if (!probe.isText) {
          openBlockedEditor(
            file,
            "此文件是二进制文件或使用了不受支持的文本编码，所以无法在文本编辑器中显示。",
            probe.reason,
            afterSave,
            true,
          );
          return;
        }
        openLargeFileConfirmation(file, afterSave);
        return;
      }

      const result = await invoke<RemoteFileTextContent>("file_open_text", {
        request: { connection, path: file.path },
      });
      if (!isCurrentEditorLoad(file.path, loadToken)) {
        return;
      }
      if (!result.isText) {
        openBlockedEditor(
          file,
          "此文件是二进制文件或使用了不受支持的文本编码，所以无法在文本编辑器中显示。",
          result.reason,
          afterSave,
          true,
        );
        return;
      }

      upsertEditorFile(
        createEditorFile(file, "ready", {
          content: result.content,
          savedContent: result.content,
          afterSave,
        }),
      );
    } catch (error) {
      if (!isCurrentEditorLoad(file.path, loadToken)) {
        return;
      }
      openBlockedEditor(file, "打开文件失败。", String(error), afterSave);
    }
  }

  function openLoadingEditor(
    file: RemoteFileEntry,
    afterSave?: RemoteEditorAfterSave,
  ) {
    upsertEditorFile(
      createEditorFile(file, "loading", {
        notice: "正在打开文件...",
        detail: file.path,
        afterSave,
      }),
    );
  }

  function openBlockedEditor(
    file: RemoteFileEntry,
    notice: string,
    detail?: string,
    afterSave?: RemoteEditorAfterSave,
    canForceRead = false,
  ) {
    upsertEditorFile(
      createEditorFile(file, "blocked", {
        notice,
        detail,
        afterSave,
        canForceRead,
      }),
    );
  }

  function openLargeFileConfirmation(
    file: RemoteFileEntry,
    afterSave?: RemoteEditorAfterSave,
    forceReadAfterConfirm = false,
  ) {
    upsertEditorFile(
      createEditorFile(file, "large-confirm", {
        notice: forceReadAfterConfirm
          ? "文件较大，强制按文本读取可能会比较慢。"
          : "文件较大，直接在编辑器中打开可能会比较慢。",
        detail: `${file.name} · ${formatRemoteFileSize(file.size)}`,
        afterSave,
        forceReadAfterConfirm,
      }),
    );
  }

  async function readEditorFile(
    file: RemoteFileEntry,
    afterSave?: RemoteEditorAfterSave,
    loadToken = nextEditorLoadToken(file.path),
    readOnly = false,
  ) {
    if (!connection) {
      message.error("连接不可用，无法打开文件");
      return;
    }

    openLoadingEditor(file, afterSave);
    const content = await invoke<string>("file_read", {
      request: { connection, path: file.path },
    });
    if (!isCurrentEditorLoad(file.path, loadToken)) {
      return;
    }
    const nextFile = createEditorFile(file, "ready", {
      content,
      savedContent: content,
      afterSave,
      readOnly,
    });
    upsertEditorFile(nextFile);
  }

  function createEditorFile(
    file: RemoteFileEntry,
    state: EditorState,
    patch: Partial<RemoteEditorFile> = {},
  ): RemoteEditorFile {
    return {
      file,
      content: "",
      savedContent: "",
      saving: false,
      problemCount: 0,
      state,
      ...patch,
    };
  }

  function upsertEditorFile(nextFile: RemoteEditorFile) {
    setEditorFiles((items) => {
      if (items.some((item) => item.file.path === nextFile.file.path)) {
        return items.map((item) =>
          item.file.path === nextFile.file.path
            ? { ...nextFile, afterSave: item.afterSave }
            : item,
        );
      }
      return [...items, nextFile];
    });
  }

  function nextEditorLoadToken(path: string) {
    editorLoadSequenceRef.current += 1;
    const nextToken = editorLoadSequenceRef.current;
    editorLoadTokensRef.current.set(path, nextToken);
    return nextToken;
  }

  function invalidateEditorLoad(path: string) {
    nextEditorLoadToken(path);
  }

  function invalidateEditorLoadsAffectedByFile(file: RemoteFileEntry) {
    for (const path of editorLoadTokensRef.current.keys()) {
      if (isRemotePathAffectedByFile(file, path)) {
        invalidateEditorLoad(path);
      }
    }
  }

  function isCurrentEditorLoad(path: string, token: number) {
    return editorLoadTokensRef.current.get(path) === token;
  }

  async function continueLargeEditorFile(path: string) {
    const editor = editorFiles.find((item) => item.file.path === path);
    if (!editor || editor.state !== "large-confirm") {
      return;
    }

    try {
      await readEditorFile(
        editor.file,
        editor.afterSave,
        undefined,
        Boolean(editor.forceReadAfterConfirm),
      );
    } catch (error) {
      setEditorFiles((items) =>
        items.map((item) =>
          item.file.path === path
            ? {
                ...item,
                state: "blocked",
                notice: "打开文件失败。",
                detail: String(error),
                canForceRead: Boolean(item.forceReadAfterConfirm),
              }
            : item,
        ),
      );
    }
  }

  async function forceReadEditorFile(path: string) {
    const editor = editorFiles.find((item) => item.file.path === path);
    if (!editor || editor.state !== "blocked" || !editor.canForceRead) {
      return;
    }

    if (editor.file.size > LARGE_EDITOR_FILE_BYTES) {
      openLargeFileConfirmation(editor.file, editor.afterSave, true);
      return;
    }

    try {
      await readEditorFile(editor.file, editor.afterSave, undefined, true);
    } catch (error) {
      openBlockedEditor(
        editor.file,
        "打开文件失败。",
        String(error),
        editor.afterSave,
        true,
      );
    }
  }

  function patchEditorFile(
    path: string,
    patch:
      | Partial<RemoteEditorFile>
      | ((item: RemoteEditorFile) => RemoteEditorFile),
  ) {
    const apply = (item: RemoteEditorFile) =>
      typeof patch === "function" ? patch(item) : { ...item, ...patch };
    editorFilesRef.current = editorFilesRef.current.map((item) =>
      item.file.path === path ? apply(item) : item,
    );
    setEditorFiles((items) =>
      items.map((item) => (item.file.path === path ? apply(item) : item)),
    );
  }

  function updateEditorContent(path: string, content: string) {
    patchEditorFile(path, { content });
  }

  function updateEditorProblems(path: string, problemCount: number) {
    setEditorFiles((items) =>
      items.map((item) =>
        item.file.path === path ? { ...item, problemCount } : item,
      ),
    );
  }

  async function saveEditor(path: string, expectedContent?: string) {
    const editor = editorFilesRef.current.find((item) => item.file.path === path);
    if (!editor || editor.state !== "ready" || editor.readOnly || editor.saving) return;
    if (!connection || !connected) {
      message.error("连接已断开，修改已保留，请重连后保存");
      return;
    }

    const token = editorLoadTokensRef.current.get(path) ?? nextEditorLoadToken(path);
    const content = editor.content;
    patchEditorFile(path, { saving: true });
    try {
      await invoke("file_write", {
        request: { connection, path, content, expectedContent: expectedContent ?? editor.savedContent },
      });
    } catch (error) {
      if (!isCurrentEditorLoad(path, token)) return;
      if (!isFileWriteConflict(error)) {
        message.error(fileWriteErrorMessage(error));
        return;
      }
      try {
        // Bind the confirmation to this version. Another save while the dialog is open must conflict again.
        const remote = await invoke<string>("file_read", { request: { connection, path } });
        if (!isCurrentEditorLoad(path, token)) return;
        modal.confirm({
          title: "远端文件已被修改",
          content: "此文件在打开后被其他程序或用户修改。继续保存会覆盖远端的新内容。",
          okText: "仍然覆盖",
          cancelText: "取消",
          okButtonProps: { danger: true },
          onOk: () => {
            if (isCurrentEditorLoad(path, token)) return saveEditorRef.current(path, remote);
          },
        });
      } catch (readError) {
        if (isCurrentEditorLoad(path, token)) message.error(fileWriteErrorMessage(readError));
      }
      return;
    } finally {
      if (isCurrentEditorLoad(path, token)) patchEditorFile(path, { saving: false });
    }

    if (!isCurrentEditorLoad(path, token)) return;
    patchEditorFile(path, { savedContent: content });
    try {
      await editor.afterSave?.(editor.file);
      message.success(editor.afterSave ? "已保存并执行后续操作" : "已保存");
    } catch (error) {
      message.error(fileWriteErrorMessage(error));
    }
  }

  function applyCloseEditor(path: string) {
    invalidateEditorLoad(path);
    const remaining = editorFilesRef.current.filter(
      (item) => item.file.path !== path,
    );
    editorFilesRef.current = remaining;
    setEditorFiles(remaining);
    if (remaining.length === 0) {
      setEditorVisible(false);
    }
    setEditorSelection((selection) => {
      if (selection?.path !== path) {
        return selection;
      }
      const nextPath = remaining[remaining.length - 1]?.file.path;
      return nextPath ? { path: nextPath } : null;
    });
  }

  function closeEditor(path: string) {
    const editor = editorFilesRef.current.find(
      (item) => item.file.path === path,
    );
    if (!editor) {
      return;
    }

    const close = () => {
      const remainingCount = editorFilesRef.current.filter(
        (item) => item.file.path !== path,
      ).length;
      if (remainingCount === 0) {
        deferEditorClose(() => applyCloseEditor(path));
        return;
      }
      applyCloseEditor(path);
    };

    if (editor.state !== "ready" || editor.content === editor.savedContent) {
      close();
      return;
    }

    modal.confirm({
      title: "关闭未保存文件？",
      content: editor.file.path,
      okText: "关闭",
      cancelText: "取消",
      onOk: close,
    });
  }

  function closeEditorWorkspace() {
    deferEditorClose(() => setEditorVisible(false));
  }

  const hasEditorFiles = editorFiles.length > 0;
  const editorOpen = editorVisible && hasEditorFiles;
  const activePath = editorSelection?.path ?? editorFiles[0]?.file.path ?? "";
  const activeEditor =
    editorFiles.find((item) => item.file.path === activePath) ?? editorFiles[0];
  const activeEditorDirty =
    activeEditor !== undefined &&
    activeEditor.state === "ready" &&
    activeEditor.content !== activeEditor.savedContent;

  saveEditorRef.current = saveEditor;
  activeEditorPathRef.current = activePath;

  useEffect(() => {
    if (!editorOpen) return;
    return registerWorkspaceShortcuts({
      element: () =>
        editorContainerRef.current?.querySelector<HTMLElement>(".ant-modal") ??
        (editorContainerRef.current?.firstElementChild as HTMLElement | null),
      enabled: () => activeRef.current,
      handlers: {
        save: () => {
          void saveEditorRef.current(activeEditorPathRef.current);
        },
      },
    });
  }, [editorOpen]);

  useEffect(() => {
    if (!connection || !activePath) {
      setEditorFolderPath("");
      setPendingEditorFolderPath(null);
      setEditorFolderFiles([]);
      setEditorExpandedFolders([]);
      return;
    }

    const currentRoot = editorFolderPathRef.current;
    const directory = editorSelection?.directory;
    const folderPath = directory?.path ?? parentRemotePath(activePath);
    if (currentRoot && (directory ? remotePathsEqual(folderPath, currentRoot) : isRemotePathInside(activePath, currentRoot))) {
      setPendingEditorFolderPath(null);
      return;
    }

    let cancelled = false;

    function applyEditorFolderListing(
      listPath: string,
      items: RemoteFileEntry[],
    ) {
      const reuseTree = remotePathsEqual(editorFolderPathRef.current, listPath);
      setEditorFolderPath(listPath);
      setPendingEditorFolderPath(null);
      if (reuseTree) {
        const next = mergeFileNodes(editorFolderFilesRef.current, items);
        setEditorFolderFiles(next);
        setEditorExpandedFolders((keys) =>
          retainExistingExpandedPaths(next, keys),
        );
        return;
      }
      setEditorFolderFiles(toFileNodes(items));
      setEditorExpandedFolders([]);
    }

    if (directory?.items) {
      applyEditorFolderListing(directory.path, directory.items);
      return;
    }

    async function loadEditorFolder() {
      try {
        const result = await invoke<RemoteFileList>("file_list", {
          request: { connection, path: folderPath },
        });
        if (!cancelled) {
          applyEditorFolderListing(result.path, result.items);
        }
      } catch {
        if (!cancelled) {
          setEditorFolderPath(folderPath);
          setPendingEditorFolderPath(null);
          setEditorFolderFiles([]);
          setEditorExpandedFolders([]);
        }
      }
    }

    setPendingEditorFolderPath(folderPath);
    void loadEditorFolder();
    return () => {
      cancelled = true;
    };
  }, [activePath, connectionKey, editorSelection]);

  async function refreshEditorFolder() {
    if (!connection || !activePath) {
      return;
    }

    const folderPath = parentRemotePath(activePath);
    try {
      const result = await invoke<RemoteFileList>("file_list", {
        request: { connection, path: folderPath },
      });
      let next = mergeFileNodes(editorFolderFilesRef.current, result.items);
      next = await hydrateExpandedFileNodes(
        next,
        sortedExpandedDirectoryPaths(editorExpandedFoldersRef.current),
        async (directoryPath) => {
          if (remotePathsEqual(directoryPath, result.path)) {
            return undefined;
          }
          const childResult = await invoke<RemoteFileList>("file_list", {
            request: { connection, path: directoryPath },
          });
          return childResult.items;
        },
      );
      setEditorFolderPath(result.path);
      setEditorFolderFiles(next);
      setEditorExpandedFolders((keys) =>
        retainExistingExpandedPaths(next, keys),
      );
    } catch (error) {
      message.error(String(error));
    }
  }

  const transfers = fileTransferActions({
    connection, createTasks: onCreateTransferTasks, updateTask: onUpdateTransferTask, message,
    afterUpload: refreshEditorFolder, retryDownloads: false,
  });

  async function submitEditorFileAction(
    type: FileActionType,
    file: RemoteFileEntry,
    value: string,
  ) {
    if (!connection) {
      message.error("连接不可用");
      return;
    }

    try {
      const result = await runRemoteFileAction({
        connection,
        type,
        file,
        value,
      });
      if (!result) {
        return;
      }

      if (type === "rename" && result.newPath) {
        const newPath = result.newPath;
        const newName = result.newPath.slice(
          result.newPath.lastIndexOf("/") + 1,
        );
        setEditorFiles((items) =>
          items.map((item) =>
            item.file.path === file.path
              ? {
                  ...item,
                  file: { ...item.file, name: newName, path: newPath },
                }
              : item,
          ),
        );
        setEditorSelection((selection) =>
          selection?.path === file.path
            ? { ...selection, path: newPath }
            : selection,
        );
      } else if (type === "delete") {
        // Large files can still have a text probe/read in flight here. Invalidate
        // those requests before removing the tabs so a late result cannot restore
        // a file (or a child of a deleted directory) that no longer exists.
        invalidateEditorLoadsAffectedByFile(file);
        setEditorFiles((items) =>
          items.filter(
            (item) => !isRemotePathAffectedByFile(file, item.file.path),
          ),
        );
        setEditorSelection((selection) =>
          selection && isRemotePathAffectedByFile(file, selection.path)
            ? null
            : selection,
        );
      }

      message.success(result.message);
      await refreshEditorFolder();
    } catch (error) {
      message.error(String(error));
    }
  }

  async function enterEditorFolder(file: RemoteFileNode) {
    if (file.kind !== "directory" || !connection) {
      return;
    }

    try {
      const result = await invoke<RemoteFileList>("file_list", {
        request: { connection, path: file.path },
      });
      setEditorFolderPath(result.path);
      setEditorFolderFiles(toFileNodes(result.items));
      setEditorExpandedFolders([]);
    } catch (error) {
      message.error(String(error));
    }
  }

  async function toggleEditorFolder(file: RemoteFileNode) {
    if (file.kind !== "directory" || !connection) {
      return;
    }

    const isExpanded = editorExpandedFoldersRef.current.includes(file.path);
    if (isExpanded) {
      setEditorExpandedFolders((keys) =>
        keys.filter((key) => key !== file.path),
      );
      return;
    }

    setEditorExpandedFolders((keys) => [...keys, file.path]);
    if (file.childNodes) {
      return;
    }

    setEditorFolderFiles((items) =>
      updateFileNode(items, file.path, (item) => ({
        ...item,
        loadingChildren: true,
      })),
    );
    try {
      const result = await invoke<RemoteFileList>("file_list", {
        request: { connection, path: file.path },
      });
      setEditorFolderFiles((items) =>
        replaceDirectoryListing(items, file.path, result.items),
      );
    } catch (error) {
      message.error(String(error));
      setEditorFolderFiles((items) =>
        updateFileNode(items, file.path, (item) => ({
          ...item,
          loadingChildren: false,
        })),
      );
    }
  }

  return (
    <>
      {hasEditorFiles && (
        <Tooltip title={`重新打开编辑器 · ${editorFiles.length} 个文件${hasUnsavedFiles ? " · 有未保存修改" : ""}`}>
          <Button
            size="small"
            icon={<Edit3 size={15} />}
            aria-label="重新打开编辑器"
            aria-haspopup="dialog"
            onClick={() => setEditorVisible(true)}
          >
            编辑器
          </Button>
        </Tooltip>
      )}

      <Modal
        className="remote-editor-modal"
        // Keep Monaco mounted while hidden to retain cursor, scroll and undo history.
        modalRender={(node) => (
          <div ref={editorContainerRef} className="remote-editor-mount">
            {node}
          </div>
        )}
        rootClassName="remote-editor-modal-root"
        wrapClassName="remote-editor-modal-wrap"
        title={
          <div className="remote-editor-modal-title">
            {!connected ? <span>连接已断开，未保存修改已保留</span> : null}
            <Tooltip title="远程编辑器">
              <Edit3 size={16} />
            </Tooltip>
            {activeEditor?.state === "ready" && !activeEditor.readOnly ? (
              <Tooltip title="保存 (Ctrl+S)">
                <Button
                  type={
                    activeEditorDirty || activeEditor.saving
                      ? "primary"
                      : "default"
                  }
                  size="small"
                  icon={<Save size={14} />}
                  loading={activeEditor.saving}
                  disabled={activeEditor.saving || !connected}
                  onClick={() => {
                    void saveEditor(activeEditor.file.path);
                  }}
                >
                  {activeEditor.saving
                    ? "保存中"
                    : activeEditorDirty
                      ? "保存"
                      : "已保存"}
                </Button>
              </Tooltip>
            ) : null}
          </div>
        }
        closable={{ "aria-label": "关闭编辑器（保留编辑状态）" }}
        open={editorOpen && active}
        afterOpenChange={(open) => {
          if (open) {
            editorContainerRef.current
              ?.querySelector<HTMLElement>(".monaco-editor [role='textbox']")
              ?.focus();
          }
        }}
        width="auto"
        centered={false}
        footer={null}
        onCancel={(event) => {
          event?.stopPropagation?.();
          closeEditorWorkspace();
        }}
      >
        {hasEditorFiles ? (
          <div className="remote-editor-shell">
            <RemoteEditorWorkspace
              connection={editorOpen && active ? connection : undefined}
              files={editorFiles}
              activePath={activePath}
              folderPath={pendingEditorFolderPath ?? editorFolderPath}
              folderFiles={
                pendingEditorFolderPath
                  ? []
                  : flattenVisibleFiles(editorFolderFiles, editorExpandedFolders)
              }
              expandedFolderPaths={
                pendingEditorFolderPath ? [] : editorExpandedFolders
              }
              onActiveChange={(path) => {
                if (path !== activePath) setEditorSelection({ path });
              }}
              onChange={updateEditorContent}
              onClose={closeEditor}
              onContinueLargeFile={(path) => void continueLargeEditorFile(path)}
              onForceRead={(path) => void forceReadEditorFile(path)}
              onDownloadFile={(file) => void transfers.chooseDownload([file])}
              onFileAction={(type, file, value) =>
                void submitEditorFileAction(type, file, value)
              }
              onOpenFile={(file) => void openEditor(file)}
              onOpenTerminal={(file) => onOpenTerminal(terminalPathFor(file))}
              onQuickDownloadFile={(file) => void transfers.quickDownload(file)}
              onRefreshFolder={() => void refreshEditorFolder()}
              onEnterFolder={(file) => void enterEditorFolder(file)}
              onToggleFolder={(file) => void toggleEditorFolder(file)}
              onUploadLocalPaths={(paths, targetDir) =>
                void transfers.upload(paths, targetDir)
              }
              onProblemsChange={updateEditorProblems}
              onSave={(path) => void saveEditor(path)}
            />
          </div>
        ) : null}
      </Modal>
    </>
  );
}

function deferEditorClose(apply: () => void) {
  window.setTimeout(apply, 0);
}
