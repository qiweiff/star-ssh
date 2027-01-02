import { localizeMessage, tr } from "../i18n";
import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { App } from "antd";
import type { ConnectionPayload, RemoteDataDirInfo } from "../types";

export type RemoteDataDirFormProps = {
  connection: ConnectionPayload;
  info: RemoteDataDirInfo;
  onConfigured: (info: RemoteDataDirInfo) => void;
};

export function useRemoteDataDirForm(
  { connection, info, onConfigured }: RemoteDataDirFormProps,
  mode: "setup" | "change" = "setup",
) {
  const { message } = App.useApp();
  const [path, setPath] = useState(
    (mode === "change" ? info.path : info.suggestedPath) || "/var/lib/star-ssh",
  );
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");

  function changePath(value: string) {
    setPath(value);
    setSaveError("");
  }

  async function submit() {
    if (saving) return;
    const nextPath = path.trim();
    if (!nextPath) {
      message.warning(tr("请确认远端数据目录"));
      return;
    }
    setSaving(true);
    setSaveError("");
    try {
      const result = await invoke<RemoteDataDirInfo & { migrated: boolean }>("set_remote_data_dir", {
        request: { connection, path: nextPath },
      });
      message.success(result.migrated ? tr("数据目录已迁移") : tr("数据目录已更新"));
      onConfigured(result);
    } catch (error) {
      setSaveError(String(error));
    } finally {
      setSaving(false);
    }
  }

  return { path, changePath, saving, saveError: localizeMessage(saveError), submit };
}
