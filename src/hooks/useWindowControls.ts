import { tr } from "../i18n";
import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { Modal } from "antd";
import { getWorkbenchTheme } from "../theme/appearance";

function signalWorkbenchReady() {
  void emit("workbench-ready", getWorkbenchTheme().colors.bg)
    .catch((error) => console.warn("Could not signal window readiness", error));
}

export function useWindowReady() {
  useEffect(() => {
    // Allow a themed workspace frame to paint. Some hidden WebViews suspend frame callbacks.
    if (document.hidden) return signalWorkbenchReady();
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(show); });
    const timeout = setTimeout(show, 180);
    function cancel() {
      cancelAnimationFrame(frame);
      clearTimeout(timeout);
    }
    function show() {
      cancel();
      signalWorkbenchReady();
    }
    return cancel;
  }, []);
}

export function useWindowControls(
  modal: ReturnType<typeof Modal.useModal>[0],
  persist: () => void,
  dirtyEditorTabs: ReadonlySet<string>,
) {
  const persistWorkspaceRef = useRef(persist);
  persistWorkspaceRef.current = persist;
  const closeConfirmedRef = useRef(false);
  const closeModalOpenRef = useRef(false);
  useWindowReady();

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;

    void getCurrentWindow()
      .onCloseRequested((event) => {
        if (closeConfirmedRef.current) {
          return;
        }

        event.preventDefault();
        confirmCloseWindow();
      })
      .then((unsubscribe) => {
        if (disposed) {
          unsubscribe();
          return;
        }
        unlisten = unsubscribe;
      });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  function confirmCloseWindow() {
    if (closeModalOpenRef.current || closeConfirmedRef.current) {
      return;
    }
    closeModalOpenRef.current = true;
    const unsaved = dirtyEditorTabs.size;
    modal.confirm({
      title: tr("关闭 StarSSH？"),
      content: unsaved
        ? tr("{0} 个标签页有未保存的修改。关闭后将丢失这些修改，并断开 SSH 会话。", unsaved)
        : tr("当前窗口将关闭，已连接的 SSH 会话也会断开。"),
      okText: unsaved ? tr("放弃修改并关闭") : tr("关闭"),
      cancelText: tr("取消"),
      okButtonProps: { danger: true },
      afterClose: () => {
        closeModalOpenRef.current = false;
      },
      onOk: async () => {
        closeConfirmedRef.current = true;
        persistWorkspaceRef.current();
        try {
          await invoke("force_exit_app");
        } catch (error) {
          closeConfirmedRef.current = false;
          throw error;
        }
      },
    });
  }

  async function minimizeWindow() {
    await getCurrentWindow().minimize();
  }

  async function toggleMaximizeWindow() {
    await getCurrentWindow().toggleMaximize();
  }

  return { onMinimize: minimizeWindow, onToggleMaximize: toggleMaximizeWindow, onClose: confirmCloseWindow };
}
