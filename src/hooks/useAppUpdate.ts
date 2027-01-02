import { tr } from "../i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { readStoredValue, writeStoredValue } from "../utils/appStorage";
import { appErrorMessage, errorText } from "../utils/errors";
import type { AppPreferences } from "./useAppPreferences";

type CheckResult =
  | { status: "manual" | "unpublished" | "current" }
  | { status: "available" | "ready"; version: string };
type DownloadProgress = {
  version: string;
  percent: number;
  resumed: boolean;
  retry: { reason: string; attempt: number; limit: number; seconds: number } | null;
};
export type UpdateState =
  | CheckResult
  | { status: "idle" | "checking" }
  | ({ status: "downloading" } & DownloadProgress)
  | { status: "installing"; version: string }
  | { status: "error"; message: string };

export type AppUpdate = ReturnType<typeof useAppUpdate>;
type UpdatePreferences = Pick<AppPreferences, "autoDownloadUpdates" | "notifyAppUpdates">;
const reminderKey = "last-update-reminder";

export function useAppUpdate(preferences: UpdatePreferences, transferring: boolean, persist: () => void) {
  const [state, setState] = useState<UpdateState>({ status: "idle" });
  const [newVersion, setNewVersion] = useState<string>();
  const [prompt, setPrompt] = useState(false);
  const [dirtyEditors, setDirtyEditors] = useState(0);
  const markDirtyEditor = useCallback(() => {
    setDirtyEditors((count) => count + 1);
    return () => setDirtyEditors((count) => count - 1);
  }, []);
  const blocked = dirtyEditors > 0 ? tr("请先在远程文件编辑器中保存或放弃更改。")
    : transferring ? tr("请等待文件传输完成，或取消传输后再安装。") : undefined;
  const options = useRef(preferences);
  options.current = preferences;
  const checkedDay = useRef("");
  const reminded = useRef("");
  const busy = useRef(false);
  const checking = state.status === "checking" || state.status === "downloading";
  const readyVersion = state.status === "ready" ? state.version : undefined;

  const check = useCallback(async (automatic = false) => {
    const day = new Date().toDateString();
    if (busy.current || (automatic && checkedDay.current === day)) return;
    checkedDay.current = day;
    busy.current = true;
    let receiving = true;
    setState({ status: "checking" });
    try {
      const progress = new Channel<DownloadProgress>();
      progress.onmessage = (data) => {
        if (!receiving) return;
        setNewVersion(data.version);
        setState((current) => current.status === "checking" || current.status === "downloading"
          ? { status: "downloading", ...data } : current);
      };
      const result = await invoke<CheckResult>("check_app_update", { automatic, day, progress });
      setState(result);
      setNewVersion("version" in result ? result.version : undefined);
      const { autoDownloadUpdates, notifyAppUpdates } = options.current;
      const shouldPrompt = result.status === "ready" && notifyAppUpdates &&
        (!automatic || autoDownloadUpdates) && reminded.current !== result.version &&
        readStoredValue(reminderKey, "") !== result.version;
      if (shouldPrompt) {
        reminded.current = result.version;
        writeStoredValue(reminderKey, result.version);
      }
      setPrompt(shouldPrompt);
    } catch (error) {
      // A failed refresh leaves the previous signed installer pending in Rust.
      if (automatic && readyVersion) {
        setNewVersion(readyVersion);
        setState({ status: "ready", version: readyVersion });
      } else {
        setState({ status: "error", message: errorText(error) });
      }
    } finally {
      receiving = false;
      busy.current = false;
    }
  }, [readyVersion]);

  useEffect(() => {
    // Resume after the request settles so a download spanning midnight doesn't skip a day.
    if (!preferences.autoDownloadUpdates || prompt || checking) return;
    let timer: ReturnType<typeof setTimeout>;
    function schedule() {
      clearTimeout(timer);
      void check(true);
      const midnight = new Date();
      midnight.setHours(24, 0, 0, 0);
      timer = setTimeout(schedule, midnight.getTime() - Date.now());
    }
    schedule();
    // A sleeping computer or a suspended WebView may miss the midnight timer.
    window.addEventListener("focus", schedule);
    document.addEventListener("visibilitychange", schedule);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", schedule);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [preferences.autoDownloadUpdates, prompt, checking, check]);

  async function install() {
    if (!prompt || state.status !== "ready" || blocked || busy.current) return;
    busy.current = true;
    setState({ status: "installing", version: state.version });
    try {
      persist();
      await invoke("install_app_update", { version: state.version });
    } catch (error) {
      setState({ status: "error", message: errorText(error) });
      busy.current = false;
    }
  }

  return {
    state: state.status === "error" ? { ...state, message: appErrorMessage(state.message) } : state,
    newVersion, prompt, blocked, markDirtyEditor, install,
    check: () => check(),
    confirm: () => setPrompt(true),
    requestInstall: (version: string) => {
      if (busy.current) return false;
      // Rust verified that this exact update is pending. The normal install
      // dialog still checks dirty editors, transfers and the pending version.
      setNewVersion(version);
      setState({ status: "ready", version });
      setPrompt(true);
      return true;
    },
    defer: () => { if (!busy.current) setPrompt(false); },
  };
}
