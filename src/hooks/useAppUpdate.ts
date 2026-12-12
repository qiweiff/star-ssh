import { useCallback, useEffect, useRef, useState } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { appErrorMessage } from "../utils/errors";

type CheckResult =
  | { status: "manual" | "unpublished" | "current" }
  | { status: "available" | "ready"; version: string };
type DownloadProgress = { version: string; percent: number };
export type UpdateState =
  | CheckResult
  | { status: "idle" | "checking" }
  | ({ status: "downloading" } & DownloadProgress)
  | { status: "installing"; version: string }
  | { status: "error"; message: string };

export type AppUpdate = ReturnType<typeof useAppUpdate>;

export function useAppUpdate(autoDownload: boolean, transferring: boolean, persist: () => void) {
  const [state, setState] = useState<UpdateState>({ status: "idle" });
  const [prompt, setPrompt] = useState(false);
  const [dirtyEditors, setDirtyEditors] = useState(0);
  const markDirtyEditor = useCallback(() => {
    setDirtyEditors((count) => count + 1);
    return () => setDirtyEditors((count) => count - 1);
  }, []);
  const blocked = dirtyEditors > 0 ? "请先在远程文件编辑器中保存或放弃更改。"
    : transferring ? "请等待文件传输完成，或取消传输后再安装。" : undefined;
  const started = useRef(false);
  const busy = useRef(false);

  async function check(automatic = false) {
    if (busy.current) return;
    busy.current = true;
    setState({ status: "checking" });
    try {
      const progress = new Channel<DownloadProgress>();
      progress.onmessage = (data) => {
        setState((current) => current.status === "checking" || current.status === "downloading"
          ? { status: "downloading", ...data } : current);
      };
      const result = await invoke<CheckResult>("check_app_update", { automatic, progress });
      setState(result);
      setPrompt(result.status === "ready");
    } catch (error) {
      setState({ status: "error", message: appErrorMessage(error) });
    } finally {
      busy.current = false;
    }
  }

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (autoDownload) void check(true);
  }, [autoDownload]);

  async function install() {
    if (!prompt || state.status !== "ready" || blocked || busy.current) return;
    busy.current = true;
    setState({ status: "installing", version: state.version });
    try {
      persist();
      await invoke("install_app_update", { version: state.version });
    } catch (error) {
      setState({ status: "error", message: appErrorMessage(error) });
      busy.current = false;
    }
  }

  return {
    state, prompt, blocked, markDirtyEditor, install,
    check: () => check(),
    confirm: () => setPrompt(true),
    defer: () => { if (!busy.current) setPrompt(false); },
  };
}
