import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { App as AntApp } from "antd";
import type { AiConnectionIdRecord } from "../types";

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

  async function createId(target: { connectionId: string } | { group: string }, label: string) {
    if (creatingRef.current || loading || error) return;
    creatingRef.current = true;
    setCreating(true);
    try {
      const command = "group" in target ? "create_ai_group_id" : "create_ai_connection_id";
      const created = await invoke<AiConnectionIdRecord>(command, { ...target, label });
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

  function create(connectionId: string, label = "") {
    return createId({ connectionId }, label);
  }

  function createGroup(group: string, label = "") {
    return createId({ group }, label);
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

  async function setEnabled(item: AiConnectionIdRecord, enabled: boolean) {
    try {
      await withBusy(item.id, async () => {
        const updated = await invoke<AiConnectionIdRecord>("set_ai_connection_id_enabled", {
          id: item.id,
          enabled,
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
      title: "删除 AI 连接 ID？",
      content: item.group
        ? `删除 ${item.id} 后，AI 将无法再使用它查询或连接分组「${item.group}」内的服务器。`
        : `删除 ${item.id} 后，AI 将无法再使用它通过本机 ssh/scp 网关访问对应服务器。`,
      okText: "删除",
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

  return { items, loading, error, refresh, creating, busyIds, create, createGroup, setEnabled, confirmDelete };
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
