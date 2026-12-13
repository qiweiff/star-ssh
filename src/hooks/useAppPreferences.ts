import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { App } from "antd";
import { appErrorMessage } from "../utils/errors";

export type AppPreferences = {
  restoreWorkspaceOnStartup: boolean;
  notifyAiAuthentication: boolean;
  autoDownloadUpdates: boolean;
  notifyAppUpdates: boolean;
};

const readErrorPreferences: AppPreferences = {
  restoreWorkspaceOnStartup: true,
  notifyAiAuthentication: true,
  autoDownloadUpdates: false,
  notifyAppUpdates: false,
};

export function useAppPreferences() {
  const { message } = App.useApp();
  const [values, setValues] = useState<AppPreferences>();
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  useEffect(() => {
    let disposed = false;
    void invoke<AppPreferences>("get_app_preferences")
      .then((preferences) => {
        if (!disposed) setValues(preferences);
      })
      .catch((error) => {
        if (!disposed) {
          setValues(readErrorPreferences);
          message.error(`无法读取偏好设置：${appErrorMessage(error)}`);
        }
      });
    return () => { disposed = true; };
  }, [message]);

  async function onChange(key: keyof AppPreferences, enabled: boolean) {
    if (!values || savingRef.current) return;
    const next = { ...values, [key]: enabled };
    savingRef.current = true;
    setSaving(true);
    try {
      await invoke("save_app_preferences", { preferences: next });
      setValues(next);
    } catch (error) {
      message.error(appErrorMessage(error));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  return values ? { values, saving, onChange } : undefined;
}
