import { tr } from "../i18n";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { App } from "antd";
import { appErrorMessage } from "../utils/errors";

export type AppPreferences = {
  restoreWorkspaceOnStartup: boolean;
  notifyAiAuthentication: boolean;
  autoConfirmSyncedHostKeys: boolean;
  autoConfirmNewAiHostKeys: boolean;
  autoDownloadUpdates: boolean;
  notifyAppUpdates: boolean;
};

const readErrorPreferences: AppPreferences = {
  restoreWorkspaceOnStartup: true,
  notifyAiAuthentication: true,
  autoConfirmSyncedHostKeys: false,
  autoConfirmNewAiHostKeys: false,
  autoDownloadUpdates: false,
  notifyAppUpdates: false,
};

export function useAppPreferences() {
  const { message } = App.useApp();
  const [values, setValues] = useState<AppPreferences>();
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const revision = useRef(0);

  useEffect(() => {
    async function reload() {
      if (savingRef.current) return;
      const request = ++revision.current;
      try {
        const preferences = await invoke<AppPreferences>("get_app_preferences");
        if (request === revision.current) setValues(preferences);
      } catch (error) {
        if (request === revision.current) {
          setValues((previous) => previous ?? readErrorPreferences);
          message.error(tr("无法读取偏好设置：{0}", appErrorMessage(error)));
        }
      }
    }
    void reload();
    const changed = listen<string>("management-changed", ({ payload }) => {
      if (payload === "preferences.set") void reload();
    });
    window.addEventListener("focus", reload);
    return () => {
      revision.current++;
      void changed.then(stop => stop()).catch(() => {});
      window.removeEventListener("focus", reload);
    };
  }, [message]);

  async function onChange(key: keyof AppPreferences, enabled: boolean) {
    if (!values || savingRef.current) return;
    revision.current++;
    savingRef.current = true;
    setSaving(true);
    try {
      setValues(await invoke<AppPreferences>("save_app_preferences", { change: { [key]: enabled } }));
    } catch (error) {
      message.error(appErrorMessage(error));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  return values ? { values, saving, onChange } : undefined;
}
