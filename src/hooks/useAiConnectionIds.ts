import { listSeparator, localizeMessage, tr } from "../i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { App as AntApp } from "antd";
import { connectionGroupLabel, formatConnectionTarget } from "../utils/connections";
import { errorText } from "../utils/errors";
import type { AiConnectionIdRecord, SavedConnection } from "../types";

export type AiConnectionIdsController = ReturnType<typeof useAiConnectionIds>;

export function useAiConnectionIds(active: boolean, refreshKey = 0) {
  const { message, modal } = AntApp.useApp();
  const [items, setItems] = useState<AiConnectionIdRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const creatingRef = useRef(false);
  const busyIdsRef = useRef(new Set<string>());
  const revisionRef = useRef(0);
  const mutationRevisionRef = useRef(0);

  const refresh = useCallback(async function load(): Promise<void> {
    const revision = ++revisionRef.current;
    const mutationRevision = mutationRevisionRef.current;
    setLoading(true);
    setError("");
    try {
      const records = await invoke<AiConnectionIdRecord[]>("list_ai_connection_ids");
      if (revision !== revisionRef.current) return;
      // A mutation may finish while a reopened manager is loading an older snapshot.
      if (mutationRevision !== mutationRevisionRef.current) return load();
      setItems(records);
    } catch (cause) {
      if (revision === revisionRef.current) setError(errorText(cause));
    } finally {
      if (revision === revisionRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void refresh();
    return () => {
      revisionRef.current += 1;
    };
  }, [active, refresh, refreshKey]);

  type Preset = "inspect" | "operate" | "full" | "ssh";
  async function createId(target: { connectionId: string } | { group: string }, label: string, preset: Preset) {
    if (creatingRef.current || loading || error) return;
    creatingRef.current = true;
    setCreating(true);
    try {
      const command = "group" in target ? "create_ai_group_id" : "create_ai_connection_id";
      const created = await invoke<AiConnectionIdRecord>(command, { ...target, label, policy: preset === "ssh" ? { mode: "off", raw: true } : { mode: preset, raw: false } });
      mutationRevisionRef.current += 1;
      setItems((current) => [created, ...current.filter((record) => record.id !== created.id)]);
      message.success(tr("AI 连接 ID 已生成"));
      return created;
    } catch (cause) {
      message.error(localizeMessage(errorText(cause)));
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  }

  function create(connectionId: string, label = "", preset: Preset = "inspect") {
    return createId({ connectionId }, label, preset);
  }

  function createGroup(group: string, label = "", preset: Preset = "inspect") {
    return createId({ group }, label, preset);
  }

  async function withBusy(id: string, action: () => Promise<void>) {
    if (busyIdsRef.current.has(id)) return;
    busyIdsRef.current.add(id);
    setBusyIds(new Set(busyIdsRef.current));
    try {
      await action();
    } catch (cause) {
      message.error(localizeMessage(errorText(cause)));
      throw cause;
    } finally {
      busyIdsRef.current.delete(id);
      setBusyIds(new Set(busyIdsRef.current));
    }
  }

  function confirmEnable(item: AiConnectionIdRecord, connection?: SavedConnection) {
    if (item.group === undefined && !connection) return;
    modal.confirm({
      title: tr("允许 AI 在本机使用此 ID？"),
      content: [item.group !== undefined
        ? tr("AI 可查看分组「{0}」中服务器的名称和备注，并连接组内当前及后续加入的服务器。", connectionGroupLabel(item.group))
        : tr("AI 可通过本机访问 {0}。", formatConnectionTarget(connection!)),
          (item.management ? tr("管理权限为{0}。", ({ off: tr("已关闭"), inspect: tr("只读巡检"), operate: tr("日常运维"), full: tr("完整管理"), custom: tr("自定义（{0}）", item.management.actions.join(listSeparator())) })[item.management.mode]) : ""),
          (item.management?.autoApprove ? tr("已开启自动同意，已授权的敏感操作也可能直接执行。") : ""),
          (item.management?.raw === false ? tr("禁止原始 SSH / SFTP。") : tr("允许直接执行命令和读写文件。"))].filter(Boolean).join(" "),
      okText: tr("授权本机"),
      cancelText: tr("取消"),
      onOk: () => setEnabled(item, true, connection),
    });
  }

  async function setEnabled(item: AiConnectionIdRecord, enabled: boolean, connection?: SavedConnection) {
    try {
      await withBusy(item.id, async () => {
        const updated = await invoke<AiConnectionIdRecord>("set_ai_connection_id_enabled", {
          id: item.id,
          enabled,
          expected: enabled ? { management: item.management, ...(item.group !== undefined ? { group: item.group } : {
            connectionId: item.connectionId, host: connection?.host, port: connection?.port, username: connection?.username,
          }) } : undefined,
        });
        mutationRevisionRef.current += 1;
        setItems((current) => current.map((record) => record.id === updated.id ? updated : record));
      });
    } catch {
      // The error is displayed by withBusy; retain the previous switch state.
    }
  }

  function confirmDelete(item: AiConnectionIdRecord) {
    modal.confirm({
      title: tr("从所有设备删除此 ID？"),
      content: tr("删除 {0} 后，本机将立即阻止新访问。其他设备在下次同步后生效。只想在这台电脑停用时，请关闭「允许本机使用」。", item.id),
      okText: tr("从所有设备删除"),
      cancelText: tr("取消"),
      okButtonProps: { danger: true },
      onOk: () => withBusy(item.id, async () => {
        await invoke("delete_ai_connection_id", { id: item.id });
        mutationRevisionRef.current += 1;
        setItems((current) => current.filter((record) => record.id !== item.id));
        message.success(tr("AI 连接 ID 已删除"));
      }),
    });
  }

  return { items, loading, error: localizeMessage(error), refresh, creating, busyIds, create, createGroup, setEnabled, confirmEnable, confirmDelete };
}
