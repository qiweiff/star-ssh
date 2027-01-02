import { getLocale, localizeMessage, tr } from "../i18n";
import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { PanelLoading } from "./Loading";
import { App as AntApp, Button, Input, Space, Tooltip } from "antd";
import type { InputRef } from "antd";
import { ScopedModal as Modal } from "../utils/tabScopedModal";
import { Folder, FolderOpen, FolderPlus } from "lucide-react";
import type {
  ConnectionPayload,
  RemoteFileEntry,
  RemoteFileList,
} from "../types";
import { formatRemoteFileSize, joinRemotePath, parentRemotePath } from "../utils/remoteFiles";
import { errorText } from "../utils/errors";
import {
  isRemoteDirectoryKind,
  isRemoteFolderNameValid,
  pickerConfirmPath,
  readStoredFileManagerPath,
  remotePathCrumbs,
  remotePathMatchesAccept,
  remotePathName,
  remotePathPickerFallbacks,
  unusedRemoteFolderName,
  type RemotePathMode,
} from "../utils/remotePath";
import { FileTypeIcon } from "./FileTypeIcon";

type RemotePathInputProps = {
  id?: string;
  value?: string;
  onChange?: (value: string) => void;
  connection?: ConnectionPayload;
  mode?: RemotePathMode;
  singleLine?: boolean;
  placeholder?: string;
  disabled?: boolean;
  accept?: string[];
  status?: "error" | "warning";
  onBlur?: () => void;
};

type JumpChip = {
  key: string;
  label: string;
  path: string;
};

export function RemotePathInput({
  id,
  value,
  onChange,
  connection,
  mode = "directory",
  singleLine = false,
  placeholder,
  disabled,
  accept,
  status,
  onBlur,
}: RemotePathInputProps) {
  const { message } = AntApp.useApp();
  const pathInputRef = useRef<InputRef>(null);
  const newFolderInputRef = useRef<InputRef>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const loadGenerationRef = useRef(0);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [currentPath, setCurrentPath] = useState("/");
  const [pathInput, setPathInput] = useState("");
  const [homePath, setHomePath] = useState<string | null>(null);
  const [items, setItems] = useState<RemoteFileEntry[]>([]);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [savingFolder, setSavingFolder] = useState(false);
  const fileManagerPath = readStoredFileManagerPath(connection);
  const canBrowse = Boolean(connection) && !disabled;
  const selected = items.find((item) => item.path === selectedPath) ?? null;
  const confirmPath = pickerConfirmPath({
    mode,
    currentPath,
    selected,
  });
  const confirmEnabled =
    mode === "directory"
      ? Boolean(currentPath) && !loading && !error && !creatingFolder
      : Boolean(confirmPath) && !loading && !error;
  const confirmLabel =
    mode === "directory"
      ? tr("选择此文件夹")
      : selected && !isRemoteDirectoryKind(selected.kind)
        ? tr("选择 {0}", selected.name)
        : tr("选择此文件");

  const locale = getLocale();
  const jumps = useMemo<JumpChip[]>(() => {
    const chips: JumpChip[] = [
      { key: "root", label: "/", path: "/" },
      { key: "home", label: tr("主目录"), path: homePath || "." },
    ];
    if (fileManagerPath) {
      chips.push({
        key: "files",
        label: tr("文件管理器"),
        path: fileManagerPath,
      });
    }
    return chips;
  }, [fileManagerPath, homePath, locale]);

  const showFileManagerChip =
    !singleLine && Boolean(fileManagerPath) && fileManagerPath !== value?.trim();

  const loadDirectory = useCallback(
    async (path: string, selectName?: string, silent = false) => {
      if (!connection) {
        return false;
      }
      const generation = ++loadGenerationRef.current;
      setLoading(true);
      if (!silent) {
        setError(null);
      }
      try {
        const result = await invoke<RemoteFileList>("file_list", {
          request: { connection, path },
        });
        if (generation !== loadGenerationRef.current) {
          return false;
        }
        setError(null);
        setCurrentPath(result.path);
        setPathInput(result.path);
        setItems(result.items);
        setCreatingFolder(false);
        if (path === ".") {
          setHomePath(result.path);
        }
        const selectedItem = selectName
          ? result.items.find((item) => item.name === selectName)
          : mode === "file"
            ? result.items.find(
                (item) =>
                  !isRemoteDirectoryKind(item.kind) &&
                  remotePathMatchesAccept(item.name, accept),
              ) ?? result.items.find((item) => !isRemoteDirectoryKind(item.kind))
            : undefined;
        setSelectedPath(selectedItem?.path ?? null);
        return true;
      } catch (loadError) {
        if (generation !== loadGenerationRef.current) {
          return false;
        }
        if (!silent) {
          setError(errorText(loadError));
        }
        return false;
      } finally {
        if (generation === loadGenerationRef.current) {
          setLoading(false);
        }
      }
    },
    [accept, connection, mode],
  );

  const goTo = useCallback(
    async (path: string, selectName?: string) => {
      const trimmed = path.trim() || ".";
      const hasParentFallback = trimmed.startsWith("/") && trimmed !== "/";
      if (await loadDirectory(trimmed, selectName, hasParentFallback)) {
        return true;
      }
      if (hasParentFallback) {
        return loadDirectory(parentRemotePath(trimmed), remotePathName(trimmed));
      }
      return false;
    },
    [loadDirectory],
  );

  const openPicker = useCallback(async () => {
    if (!connection) {
      message.warning(tr("连接成功后可浏览远端路径"));
      return;
    }
    setOpen(true);
    setError(null);
    setItems([]);
    setSelectedPath(null);
    setCreatingFolder(false);
    setSavingFolder(false);
    setLoading(true);
    const requested = value?.trim() ?? "";
    const fallbacks = remotePathPickerFallbacks({
      value: requested,
      fileManagerPath,
    });
    for (const [index, path] of fallbacks.entries()) {
      const selectName =
        mode === "file" &&
        requested &&
        requested.startsWith("/") &&
        parentRemotePath(requested) === path
          ? remotePathName(requested)
          : undefined;
      const last = index === fallbacks.length - 1;
      if (await loadDirectory(path, selectName, !last)) {
        return;
      }
    }
  }, [connection, fileManagerPath, loadDirectory, message, mode, value]);

  const closePicker = useCallback(() => {
    loadGenerationRef.current += 1;
    setOpen(false);
    setLoading(false);
  }, []);

  const applyPath = useCallback(
    (nextPath: string) => {
      onChange?.(nextPath);
      closePicker();
    },
    [closePicker, onChange],
  );

  const confirmSelection = useCallback(() => {
    if (!confirmEnabled || !confirmPath || creatingFolder) {
      return;
    }
    applyPath(confirmPath);
  }, [applyPath, confirmEnabled, confirmPath, creatingFolder]);

  const cancelCreateFolder = useCallback(() => {
    setCreatingFolder(false);
    setNewFolderName("");
    setSavingFolder(false);
  }, []);

  const startCreateFolder = useCallback(() => {
    if (loading || error || savingFolder) {
      return;
    }
    if (creatingFolder) {
      newFolderInputRef.current?.focus({ preventScroll: true });
      newFolderInputRef.current?.select();
      return;
    }
    setCreatingFolder(true);
    setNewFolderName(unusedRemoteFolderName(items.map((item) => item.name)));
    window.requestAnimationFrame(() => {
      newFolderInputRef.current?.focus({ preventScroll: true });
      newFolderInputRef.current?.select();
    });
  }, [creatingFolder, error, items, loading, savingFolder]);

  const submitCreateFolder = useCallback(async () => {
    if (!connection || savingFolder) {
      return;
    }
    const name = newFolderName.trim();
    if (!isRemoteFolderNameValid(name)) {
      message.warning(tr("请输入不含斜杠的文件夹名称"));
      return;
    }
    if (items.some((item) => item.name === name)) {
      message.warning(tr("当前目录已有同名文件或文件夹"));
      return;
    }
    setSavingFolder(true);
    const nextPath = joinRemotePath(currentPath, name);
    try {
      await invoke("file_create", {
        request: {
          connection,
          path: nextPath,
          isDirectory: true,
        },
      });
      message.success(tr("文件夹已创建"));
      setCreatingFolder(false);
      setNewFolderName("");
      if (!(await goTo(nextPath))) {
        await loadDirectory(currentPath);
      }
    } catch (createError) {
      message.error(localizeMessage(errorText(createError)));
    } finally {
      setSavingFolder(false);
    }
  }, [connection, currentPath, goTo, items, loadDirectory, message, newFolderName, savingFolder]);

  const enterItem = useCallback(
    (item: RemoteFileEntry) => {
      if (isRemoteDirectoryKind(item.kind) || item.kind === "symlink") {
        void goTo(item.path);
        return;
      }
      if (mode === "file") {
        applyPath(item.path);
      }
    },
    [applyPath, goTo, mode],
  );

  const selectItem = useCallback(
    (item: RemoteFileEntry) => {
      if (mode === "directory" && !isRemoteDirectoryKind(item.kind)) {
        return;
      }
      setSelectedPath(item.path);
    },
    [mode],
  );

  const moveSelection = useCallback(
    (offset: number) => {
      const candidates =
        mode === "directory"
          ? items.filter((item) => isRemoteDirectoryKind(item.kind))
          : items;
      if (!candidates.length) {
        return;
      }
      const currentIndex = candidates.findIndex((item) => item.path === selectedPath);
      const nextIndex =
        currentIndex < 0
          ? offset > 0
            ? 0
            : candidates.length - 1
          : Math.min(
              candidates.length - 1,
              Math.max(0, currentIndex + offset),
            );
      const next = candidates[nextIndex];
      setSelectedPath(next.path);
      const rows = listRef.current?.querySelectorAll<HTMLElement>(".remote-path-row");
      rows?.forEach((row) => {
        if (row.dataset.path === next.path) {
          row.scrollIntoView({ block: "nearest" });
        }
      });
    },
    [items, mode, selectedPath],
  );

  function handlePickerKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const inField =
      event.target instanceof HTMLInputElement ||
      event.target instanceof HTMLTextAreaElement;

    if (creatingFolder || loading) {
      return;
    }

    if (event.key === "Enter") {
      event.stopPropagation();
      if (inField) {
        return;
      }
      event.preventDefault();
      if (event.metaKey || event.ctrlKey) {
        confirmSelection();
        return;
      }
      if (selected && (isRemoteDirectoryKind(selected.kind) || selected.kind === "symlink")) {
        enterItem(selected);
        return;
      }
      confirmSelection();
      return;
    }

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      moveSelection(event.key === "ArrowDown" ? 1 : -1);
      return;
    }

    if (event.key === "Backspace" && !inField) {
      event.preventDefault();
      if (currentPath && currentPath !== "/") {
        void goTo(parentRemotePath(currentPath));
      }
    }
  }

  return (
    <div className="remote-path-field">
      <Space.Compact block className="remote-path-input">
        <Input
          id={id}
          name="remote-path"
          prefix={singleLine && mode === "directory" ? <Folder size={15} aria-hidden="true" /> : undefined}
          value={value}
          status={status}
          disabled={disabled}
          placeholder={placeholder}
          autoComplete="off"
          onChange={(event) => onChange?.(event.target.value)}
          onBlur={onBlur}
        />
        <Tooltip title={canBrowse ? tr("浏览远端") : tr("连接成功后可浏览远端路径")}>
          <Button
            type="default"
            disabled={!canBrowse}
            aria-label={tr("浏览远端路径")}
            icon={<FolderOpen size={14} />}
            onClick={() => void openPicker()}
          >
            {singleLine ? tr("浏览") : null}
          </Button>
        </Tooltip>
      </Space.Compact>
      {showFileManagerChip ? (
        <div className="remote-path-chips">
          <button
            type="button"
            className="remote-path-chip"
            disabled={disabled}
            onClick={() => onChange?.(fileManagerPath!)}
          >
            {tr("文件管理器 ·")} <em>{fileManagerPath}</em>
          </button>
        </div>
      ) : null}
      <Modal
        className="remote-path-picker-modal"
        title={
          <div className="remote-path-picker-heading">
            <strong>{mode === "directory" ? tr("选择远端目录") : tr("选择远端文件")}</strong>
            <span>
              {connection?.host ? tr("{0} · 当前 SSH 用户可访问的路径", connection.host) : tr("当前 SSH 用户可访问的路径")}
            </span>
          </div>
        }
        open={open}
        width={640}
        centered
        zIndex={1200}
        destroyOnHidden
        maskClosable
        footer={
          <div className="remote-path-picker-footer">
            <div className="remote-path-current">
              {mode === "directory" ? tr("将选择") : tr("当前")}{" "}
              <code>{currentPath || "—"}</code>
            </div>
            <Space>
              <Button onClick={closePicker}>{tr("取消")}</Button>
              <Button type="primary" disabled={!confirmEnabled} onClick={confirmSelection}>
                <Tooltip title={mode === "file" && selected ? confirmLabel : undefined}>
                  <span className="remote-path-confirm">{confirmLabel}</span>
                </Tooltip>
              </Button>
            </Space>
          </div>
        }
        onCancel={() => {
          if (creatingFolder) {
            cancelCreateFolder();
            return;
          }
          closePicker();
        }}
        afterOpenChange={(opened) => {
          if (opened) {
            pathInputRef.current?.focus({ preventScroll: true });
          }
        }}
      >
        <div
          className="remote-path-picker"
          onKeyDown={handlePickerKeyDown}
        >
          <div className="remote-path-picker-nav">
            <div className="remote-path-picker-pathbar">
              <FolderOpen size={15} />
              <Input
                ref={pathInputRef}
                variant="borderless"
                name="remote-path-picker"
                value={pathInput}
                autoComplete="off"
                onChange={(event) => setPathInput(event.target.value)}
                onPressEnter={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  void goTo(pathInput);
                }}
              />
            </div>
            <Button
              disabled={loading || Boolean(error) || savingFolder}
              icon={<FolderPlus size={14} />}
              onClick={startCreateFolder}
            >
              {tr("新建文件夹")}
            </Button>
          </div>
          <div className="remote-path-jumps">
            {jumps.map((jump) => {
              const active =
                jump.path === currentPath ||
                (jump.key === "home" && homePath === currentPath);
              return (
                <button
                  key={jump.key}
                  type="button"
                  className={`remote-path-jump${active ? " is-active" : ""}`}
                  onClick={() => void goTo(jump.path)}
                >
                  {jump.label}
                </button>
              );
            })}
          </div>
          <div className="remote-path-crumbs">
            {remotePathCrumbs(currentPath).map((crumb, index, crumbs) => {
              const last = index === crumbs.length - 1;
              return (
                <span key={crumb.path}>
                  {index > 0 ? <span className="remote-path-crumb-sep">›</span> : null}
                  {last ? (
                    <b>{crumb.label}</b>
                  ) : (
                    <button
                      type="button"
                      className="remote-path-crumb"
                      onClick={() => void goTo(crumb.path)}
                    >
                      {crumb.label}
                    </button>
                  )}
                </span>
              );
            })}
          </div>
          <div className="remote-path-list-wrap">
            {loading ? <PanelLoading label={tr("正在读取目录")} layout="list" /> : (
              <div className="remote-path-list" ref={listRef} role="listbox">
                {error ? (
                  <div className="remote-path-list-empty">{localizeMessage(error)}</div>
                ) : items.length === 0 && !creatingFolder ? (
                  <div className="remote-path-list-empty">
                    {mode === "directory"
                      ? tr("此目录为空。可以直接选择当前文件夹，或新建子文件夹。")
                      : tr("此目录为空")}
                  </div>
                ) : (
                  <>
                    {creatingFolder ? (
                      <div className="remote-path-row is-creating">
                        <FileTypeIcon
                          file={{ kind: "directory", name: newFolderName.trim() || tr("新建文件夹") }}
                        />
                        <Input
                          ref={newFolderInputRef}
                          name="remote-new-folder"
                          size="small"
                          value={newFolderName}
                          autoComplete="off"
                          disabled={savingFolder}
                          onChange={(event) => setNewFolderName(event.target.value)}
                          onPressEnter={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            void submitCreateFolder();
                          }}
                          onKeyDown={(event) => {
                            if (event.key === "Escape") {
                              event.preventDefault();
                              event.stopPropagation();
                              cancelCreateFolder();
                            }
                          }}
                        />
                      </div>
                    ) : null}
                    {items.map((item) => {
                    const directory = isRemoteDirectoryKind(item.kind);
                    const muted = mode === "directory" && !directory;
                    const preferred =
                      mode === "file" &&
                      !directory &&
                      remotePathMatchesAccept(item.name, accept);
                    return (
                      <button
                        key={item.path}
                        type="button"
                        role="option"
                        data-path={item.path}
                        aria-selected={selectedPath === item.path}
                        className={[
                          "remote-path-row",
                          selectedPath === item.path ? "is-active" : "",
                          muted ? "is-muted" : "",
                          preferred ? "is-preferred" : "",
                        ]
                          .filter(Boolean)
                          .join(" ")}
                        onClick={() => selectItem(item)}
                        onDoubleClick={() => enterItem(item)}
                      >
                        <FileTypeIcon file={item} />
                        <span className="remote-path-row-name">{item.name}</span>
                        <span className="remote-path-row-meta">
                          {directory ? tr("进入") : formatRemoteFileSize(item.size)}
                        </span>
                      </button>
                    );
                  })}
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </Modal>
    </div>
  );
}
