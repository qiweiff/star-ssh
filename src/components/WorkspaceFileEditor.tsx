import { mark, tr } from "../i18n";
import { useEffect, useRef, useState } from "react";
import { registerWorkspaceShortcuts } from "../utils/workspaceShortcuts";
import { invoke } from "@tauri-apps/api/core";
import { App as AntApp } from "antd";
import { useScopedModal } from "../utils/tabScopedModal";
import type { EditorSummary } from "../workspace/WorkspaceEditorControls";
import {
  RemoteEditorWorkspace,
  type RemoteEditorFile,
} from "./RemoteEditorWorkspace";
import type {
  ConnectionPayload,
  RemoteEditorAfterSave,
  RemoteEditorOpenRequest,
  RemoteFileEntry,
  RemoteFilePosition,
  RemoteFileTextContent,
  RemoteFileTextProbe,
} from "../types";
import {
  fileWriteErrorMessage,
  isFileWriteConflict,
  isRemotePathAffectedByFile,
  observeRemoteFileChanges,
  remoteFileTarget,
} from "../utils/remoteFileActions";
import { formatRemoteFileSize } from "../utils/remoteFiles";

const LARGE_EDITOR_FILE_BYTES = 5 * 1024 * 1024;
type EditorState = RemoteEditorFile["state"];
type WorkspaceFileEditorProps = {
  active: boolean;
  markDirtyEditor?: () => () => void;
  connected: boolean;
  connection?: ConnectionPayload;
  editorOpenRequest?: RemoteEditorOpenRequest;
  onEditorOpenRequestHandled: (id: number) => void;
  visible: boolean;
  maximized: boolean;
  onMaximize: () => void;
  onOpenFolder: (path: string) => void;
  onSummaryChange: (summary: EditorSummary) => void;
};

export function WorkspaceFileEditor({
  active,
  markDirtyEditor,
  connected,
  connection,
  editorOpenRequest,
  onEditorOpenRequestHandled,
  visible,
  maximized,
  onMaximize,
  onOpenFolder,
  onSummaryChange,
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
  const [selectedPath, setSelectedPath] = useState("");
  const [focusRequest, setFocusRequest] = useState(0);
  const [position, setPosition] = useState<RemoteFilePosition>();
  useEffect(() => {
    onSummaryChange({ count: editorFiles.length, dirty: hasUnsavedFiles });
  }, [editorFiles.length, hasUnsavedFiles, onSummaryChange]);

  const editorLoadTokensRef = useRef(new Map<string, number>());
  const editorLoadSequenceRef = useRef(0);
  const handledEditorRequestIdRef = useRef<number | null>(null);
  const editorFilesRef = useRef<RemoteEditorFile[]>([]);
  const saveEditorRef = useRef<
    (path: string, expectedContent?: string) => Promise<void>
  >(async () => {});
  const activeEditorPathRef = useRef("");
  const connectionKey = connection ? remoteFileTarget(connection) : "";

  useEffect(() => {
    editorFilesRef.current = [];
    setEditorFiles([]);
    setSelectedPath("");
    editorLoadTokensRef.current.clear();
    handledEditorRequestIdRef.current = null;
    const unsubscribe = connectionKey ? observeRemoteFileChanges(connectionKey, handleFileChange) : undefined;
    return () => {
      unsubscribe?.();
      editorLoadTokensRef.current.clear();
    };
  }, [connectionKey]);

  editorFilesRef.current = editorFiles;

  useEffect(() => {
    if (!editorOpenRequest) {
      return;
    }
    if (handledEditorRequestIdRef.current === editorOpenRequest.id) {
      return;
    }
    handledEditorRequestIdRef.current = editorOpenRequest.id;
    const { file, afterSave, id } = editorOpenRequest;
    setFocusRequest(id);
    setPosition(editorOpenRequest.position);
    void openEditor(file, afterSave, !!editorOpenRequest.position);
    onEditorOpenRequestHandled(editorOpenRequest.id);
  }, [editorOpenRequest?.id, onEditorOpenRequestHandled]);

  async function openEditor(
    file: RemoteFileEntry,
    afterSave?: RemoteEditorAfterSave,
    jumpToLocation = false,
  ) {
    if (!connection) {
      return;
    }

    setSelectedPath(file.path);
    if (editorFilesRef.current.some((item) => item.file.path === file.path)) {
      if (jumpToLocation) return;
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
        mark("无法在文本编辑器中显示。"),
        mark("只能编辑普通文件。"),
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
            mark("此文件是二进制文件或使用了不受支持的文本编码，所以无法在文本编辑器中显示。"),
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
          mark("此文件是二进制文件或使用了不受支持的文本编码，所以无法在文本编辑器中显示。"),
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
      openBlockedEditor(file, mark("打开文件失败。"), String(error), afterSave);
    }
  }

  function openLoadingEditor(
    file: RemoteFileEntry,
    afterSave?: RemoteEditorAfterSave,
  ) {
    upsertEditorFile(
      createEditorFile(file, "loading", {
        notice: mark("正在打开文件..."),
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
          ? mark("文件较大，强制按文本读取可能会比较慢。")
          : mark("文件较大，直接在编辑器中打开可能会比较慢。"),
        detail: `${file.name} · ${formatRemoteFileSize(file.size)}`,
        afterSave,
        forceReadAfterConfirm,
      }),
    );
  }

  async function readEditorFile(
    file: RemoteFileEntry,
    afterSave?: RemoteEditorAfterSave,
    readOnly = false,
  ) {
    if (!connection) {
      message.error(tr("连接不可用，无法打开文件"));
      return;
    }

    const loadToken = nextEditorLoadToken(file.path);
    openLoadingEditor(file, afterSave);
    let content: string;
    try {
      content = await invoke<string>("file_read", {
        request: { connection, path: file.path },
      });
    } catch (error) {
      if (isCurrentEditorLoad(file.path, loadToken)) {
        openBlockedEditor(file, mark("打开文件失败。"), String(error), afterSave, readOnly);
      }
      return;
    }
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

  function isCurrentEditorLoad(path: string, token: number) {
    return editorLoadTokensRef.current.get(path) === token;
  }

  async function continueLargeEditorFile(path: string) {
    const editor = editorFiles.find((item) => item.file.path === path);
    if (!editor || editor.state !== "large-confirm") {
      return;
    }

    await readEditorFile(editor.file, editor.afterSave, editor.forceReadAfterConfirm);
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

    await readEditorFile(editor.file, editor.afterSave, true);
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
      message.error(tr("连接已断开，修改已保留，请重连后保存"));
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
          title: tr("远端文件已被修改"),
          content: tr("此文件在打开后被其他程序或用户修改。继续保存会覆盖远端的新内容。"),
          okText: tr("仍然覆盖"),
          cancelText: tr("取消"),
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
      message.success(editor.afterSave ? tr("已保存并执行后续操作") : tr("已保存"));
    } catch (error) {
      message.error(fileWriteErrorMessage(error));
    }
  }

  function handleFileChange(file: RemoteFileEntry, newPath?: string) {
    for (const item of editorFilesRef.current) {
      const path = item.file.path;
      if (item.detached || !isRemotePathAffectedByFile(file, path)) continue;
      const next = newPath && newPath + path.slice(file.path.length);
      if (next === path) continue;
      // Invalidate pending reads, writes and overwrite dialogs tied to the old path.
      editorLoadTokensRef.current.delete(path);
      if (item.state === "ready" && next && !editorFilesRef.current.some((entry) => entry.file.path === next)) {
        nextEditorLoadToken(next);
        patchEditorFile(path, {
          file: { ...item.file, path: next, name: next.slice(next.lastIndexOf("/") + 1) },
          saving: false,
        });
        setSelectedPath((selected) => selected === path ? next : selected);
      } else if (item.saving || item.content !== item.savedContent) {
        nextEditorLoadToken(path);
        patchEditorFile(path, { detached: true, readOnly: true, saving: false });
      } else {
        applyCloseEditor(path);
      }
    }
  }

  function applyCloseEditor(path: string) {
    editorLoadTokensRef.current.delete(path);
    const index = editorFilesRef.current.findIndex((item) => item.file.path === path);
    const remaining = editorFilesRef.current.filter(
      (item) => item.file.path !== path,
    );
    editorFilesRef.current = remaining;
    setEditorFiles(remaining);
    setSelectedPath((current) => {
      if (current !== path) return current;
      return (remaining[index] ?? remaining[remaining.length - 1])?.file.path ?? "";
    });
  }

  function closeEditor(path: string) {
    const editor = editorFilesRef.current.find(
      (item) => item.file.path === path,
    );
    if (!editor) {
      return;
    }

    if (editor.saving) return;
    if (editor.state !== "ready" || editor.content === editor.savedContent) {
      applyCloseEditor(path);
      return;
    }

    const token = editorLoadTokensRef.current.get(path);
    modal.confirm({
      title: tr("关闭未保存文件？"),
      content: editor.file.path,
      okText: tr("放弃修改"),
      okButtonProps: { danger: true },
      cancelText: tr("取消"),
      onOk: () => {
        if (token !== undefined && isCurrentEditorLoad(path, token)) applyCloseEditor(path);
      },
    });
  }

  const activeEditor = editorFiles.find((item) => item.file.path === selectedPath) ?? editorFiles[0];
  const activePath = activeEditor?.file.path ?? "";
  saveEditorRef.current = saveEditor;
  activeEditorPathRef.current = activePath;

  useEffect(() => registerWorkspaceShortcuts({
    element: () => editorContainerRef.current,
    enabled: () => activeRef.current,
    handlers: {
      save: () => void saveEditorRef.current(activeEditorPathRef.current),
    },
  }), []);

  if (!activeEditor) return null;
  return (
    <div className="workspace-editor" ref={editorContainerRef} hidden={!visible} inert={!active}>
      <RemoteEditorWorkspace
        active={active}
        connected={connected}
        focusRequest={focusRequest}
        targetPosition={position}
        maximized={maximized}
        onMaximize={onMaximize}
        files={editorFiles}
        activePath={activePath}
        onActiveChange={setSelectedPath}
        onChange={updateEditorContent}
        onClose={closeEditor}
        onContinueLargeFile={(path) => void continueLargeEditorFile(path)}
        onForceRead={(path) => void forceReadEditorFile(path)}
        onOpenFolder={onOpenFolder}
        onProblemsChange={updateEditorProblems}
        onSave={(path) => void saveEditor(path)}
      />
    </div>
  );
}
