import { tr, watchLanguage } from "../i18n";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { App } from "antd";
import { appErrorMessage } from "../utils/errors";
import { watchTheme } from "../theme/appearance";
import { watchDefaultMenu } from "../workspace/menuPreferences";

export type AppPreferences = {
  restoreWorkspaceOnStartup: boolean;
  notifyAiAuthentication: boolean;
  reduceAiConfirmations: boolean;
  allowAiSshFallback: boolean;
  autoConfirmSyncedHostKeys: boolean;
  autoConfirmNewAiHostKeys: boolean;
  autoDownloadUpdates: boolean;
  notifyAppUpdates: boolean;
};

const readErrorPreferences: AppPreferences = {
  restoreWorkspaceOnStartup: true,
  notifyAiAuthentication: true,
  reduceAiConfirmations: false,
  allowAiSshFallback: false,
  autoConfirmSyncedHostKeys: false,
  autoConfirmNewAiHostKeys: false,
  autoDownloadUpdates: false,
  notifyAppUpdates: false,
};

export type PreferencesController = NonNullable<ReturnType<typeof useAppPreferences>>;

export function useAppPreferences() {
  const { message } = App.useApp();
  const [values, setValues] = useState<AppPreferences>();
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const revision = useRef(0);
  const pendingReload = useRef<() => void>(undefined);

  useEffect(() => {
    const dispose = [watchLanguage(), watchTheme(), watchDefaultMenu()];
    return () => dispose.forEach(stop => stop());
  }, []);

  useEffect(() => {
    let disposed = false;
    async function reload() {
      if (disposed) return;
      if (savingRef.current) {
        // An MCP write can follow our commit before invoke resolves.
        pendingReload.current = reload;
        return;
      }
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
    const changed = listen("app-preferences-changed", reload);
    // Register before reading the snapshot so a concurrent save isn't lost.
    void changed.then(reload, reload);
    window.addEventListener("focus", reload);
    return () => {
      disposed = true;
      pendingReload.current = undefined;
      revision.current++;
      void changed.then(stop => stop()).catch(() => {});
      window.removeEventListener("focus", reload);
    };
  }, [message]);

  async function onChange(key: keyof AppPreferences, enabled: boolean) {
    if (!values || savingRef.current) return;
    const request = ++revision.current;
    savingRef.current = true;
    setSaving(true);
    try {
      const preferences = await invoke<AppPreferences>("save_app_preferences", { change: { [key]: enabled } });
      if (request === revision.current) setValues(preferences);
    } catch (error) {
      if (request === revision.current) message.error(appErrorMessage(error));
    } finally {
      savingRef.current = false;
      setSaving(false);
      const reload = pendingReload.current;
      pendingReload.current = undefined;
      reload?.();
    }
  }

  return values ? { values, saving, onChange } : undefined;
}
