import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { App as AntApp } from "antd";
import { connectionGroupLabel, formatConnectionTarget } from "../utils/connections";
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
      message.success("AI 连接 ID 已生成");
      return created;
    } catch (cause) {
      message.error(errorText(cause));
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
      message.error(errorText(cause));
      throw cause;
    } finally {
      busyIdsRef.current.delete(id);
      setBusyIds(new Set(busyIdsRef.current));
    }
  }

  function confirmEnable(item: AiConnectionIdRecord, connection?: SavedConnection) {
    if (item.group === undefined && !connection) return;
    modal.confirm({
      title: "允许 AI 在本机使用此 ID？",
      content: (item.group !== undefined
        ? `AI 可查看分组「${connectionGroupLabel(item.group)}」中服务器的名称和备注，并连接组内当前及后续加入的服务器。`
        : `AI 可通过本机访问 ${formatConnectionTarget(connection!)}。`) +
          (item.management ? `管理权限为${({ off: "关闭", inspect: "只读巡检", operate: "日常运维", full: "完整管理", custom: "自定义（" + item.management.actions.join("、") + "）" })[item.management.mode]}。` : "") +
          (item.management?.raw === false ? "禁止原始 SSH / SFTP。" : "允许直接执行命令和读写文件。"),
      okText: "授权本机",
      cancelText: "取消",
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
      title: "从所有设备删除此 ID？",
      content: `删除 ${item.id} 后，本机将立即阻止新访问。其他设备在下次同步后生效。只想在这台电脑停用时，请关闭「允许本机使用」。`,
      okText: "从所有设备删除",
      cancelText: "取消",
      okButtonProps: { danger: true },
      onOk: () => withBusy(item.id, async () => {
        await invoke("delete_ai_connection_id", { id: item.id });
        mutationRevisionRef.current += 1;
        setItems((current) => current.filter((record) => record.id !== item.id));
        message.success("AI 连接 ID 已删除");
      }),
    });
  }

  return { items, loading, error, refresh, creating, busyIds, create, createGroup, setEnabled, confirmEnable, confirmDelete };
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
