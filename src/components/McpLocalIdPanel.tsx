import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { App as AntApp, Button, Switch, Tag, Typography } from "antd";
import {
  Cloud, Copy, Folders, KeyRound, Monitor, PackageOpen, Plus, ShieldCheck,
  SlidersHorizontal, SquareCode, Trash2,
} from "lucide-react";
import { tr } from "../i18n";
import { usePanelData } from "../hooks/usePanelData";
import { appErrorMessage } from "../utils/errors";
import { copyTextToClipboard } from "../utils/clipboard";
import { ScopedModal } from "../utils/tabScopedModal";
import { PanelData } from "./PanelData";

function localScopes() {
  return [
    { key: "connections", icon: Folders, title: tr("连接与分组"), detail: tr("管理所有已保存的连接和分组，包括导入和导出") },
    { key: "keys", icon: KeyRound, title: tr("密钥库"), detail: tr("查看密钥摘要，生成、导出或删除密钥") },
    { key: "scripts", icon: SquareCode, title: tr("脚本库"), detail: tr("管理本机脚本，远端执行仍需连接 ID") },
    { key: "ca", icon: ShieldCheck, title: tr("自建 CA"), detail: tr("创建或导入本机 CA，导出 CA 公钥证书") },
    { key: "sync", icon: Cloud, title: tr("配置同步"), detail: tr("同步配置、处理冲突和恢复历史版本") },
    { key: "preferences", icon: SlidersHorizontal, title: tr("偏好设置"), detail: tr("查看或修改本机的 StarSSH 设置") },
    { key: "desktop", icon: PackageOpen, title: tr("客户端管理"), detail: tr("打开指定页面、更新或退出 StarSSH") },
  ] as const;
}

type LocalMcpScope = ReturnType<typeof localScopes>[number]["key"];
type Grant = { enabled: boolean; scopes: LocalMcpScope[] };
type LocalMcpId = Grant & { id: string; revision: string };
type Snapshot = { profile: string; item: LocalMcpId | null };
type Operation = "save" | "toggle" | "delete";
const readLocalId = () => invoke<Snapshot>("get_local_mcp_id");

export function McpLocalIdPanel({ active, refreshKey }: { active: boolean; refreshKey?: number }) {
  const { message } = AntApp.useApp();
  const state = usePanelData("local-mcp-id", readLocalId, { auto: false });
  const [draft, setDraft] = useState<{ base: string; scopes: LocalMcpScope[] }>();
  const [deleting, setDeleting] = useState<string>();
  const [busy, setBusy] = useState<Operation>();
  const writing = useRef(false);
  const pendingRead = useRef(false);

  useEffect(() => {
    if (!active) {
      setDeleting(undefined);
      return;
    }
    const reload = () => {
      if (writing.current) pendingRead.current = true;
      else void state.refresh();
    };
    reload();
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, [active, refreshKey, state.refresh]);

  const current = state.data?.item;
  // Never apply a draft or a deletion confirmation to another grant or profile.
  const base = JSON.stringify([state.data?.profile, current?.revision]);
  const options = localScopes();
  const saved = current?.scopes ?? [];
  const selected = draft?.base === base ? draft.scopes : saved;
  const dirty = selected.length !== saved.length || selected.some(key => !saved.includes(key));
  const disabled = !active || !!busy || state.loading || !!state.error;

  function toggleScope(key: LocalMcpScope, checked: boolean) {
    setDraft({ base, scopes: checked ? [...selected, key] : selected.filter(s => s !== key) });
  }

  async function write(operation: Operation, request: Grant | null) {
    if (!state.data || disabled || writing.current) return;
    writing.current = true;
    setBusy(operation);
    const { profile, item: expected } = state.data;
    try {
      const item = await invoke<LocalMcpId | null>("set_local_mcp_id", { profile, expected, request });
      state.setData({ profile, item });
      // Pausing access must be immediate, even with unsaved changes to the scope list.
      setDraft(operation === "toggle" && dirty && item
        ? { base: JSON.stringify([profile, item.revision]), scopes: selected }
        : undefined);
      if (!item) message.success(tr("本机 ID 已删除"));
      else if (!expected) message.success(tr("本机 ID 已生成并启用"));
      else if (operation === "save") message.success(tr("本机权限已保存"));
    } catch (error) {
      message.error(appErrorMessage(error));
      await state.refresh();
    } finally {
      setDeleting(undefined);
      writing.current = false;
      setBusy(undefined);
      if (pendingRead.current) {
        pendingRead.current = false;
        await state.refresh();
      }
    }
  }

  async function copyId(id: string) {
    try {
      await copyTextToClipboard(id);
      message.success(tr("ID 已复制"));
    } catch (error) {
      message.error(appErrorMessage(error));
    }
  }

  const hint = !selected.length
    ? current ? tr("至少保留一项权限，或直接停用 ID。") : tr("先选择权限，每次操作仍需在本机确认。")
    : current && !current.enabled && dirty ? tr("请先保存或取消权限更改，再启用 ID。") : tr("每次操作都需要你在本机确认。");

  return (
    <PanelData state={state} layout="list" label={tr("正在读取本机 MCP ID")}>
      <section className="mcp-local" aria-label={tr("本机管理")}>
        <header className="mcp-local-heading">
          <div>
            <div className="mcp-local-title">
              <h3>{tr("本机 MCP ID")}</h3>
              <Tag color={current?.enabled ? "success" : "default"}>
                {!current ? tr("未生成") : current.enabled ? tr("已启用") : tr("已停用")}
              </Tag>
            </div>
            <Typography.Text type="secondary">
              {tr("仅管理这台电脑上的当前 StarSSH 配置，不能连接服务器。ID 和权限不随账号同步。")}
            </Typography.Text>
          </div>
          {current && (
            <label className="mcp-local-toggle">
              {tr("启用 ID")}
              <Switch checked={current.enabled} loading={busy === "toggle"} aria-label={tr("启用本机 ID")}
                disabled={disabled || (!current.enabled && dirty)}
                onChange={enabled => void write("toggle", { enabled, scopes: saved })} />
            </label>
          )}
        </header>
        {current && (
          <div>
            <div className="mcp-local-key">
              <Monitor size={16} aria-hidden="true" />
              <code>{current.id}</code>
              <Button type="link" icon={<Copy size={15} />} disabled={disabled}
                onClick={() => void copyId(current.id)}>{tr("复制 ID")}</Button>
              <Button type="text" danger icon={<Trash2 size={15} />} disabled={disabled}
                onClick={() => setDeleting(base)}>{tr("删除")}</Button>
            </div>
            {!current.enabled && <Typography.Text type="warning">{tr("已暂停新的管理请求，ID 和已保存的权限仍会保留。")}</Typography.Text>}
          </div>
        )}
        <div>
          <div className="mcp-local-label">
            <strong>{tr("允许 AI 申请的操作")}</strong>
            <Typography.Text type="secondary" aria-live="polite">
              {current && dirty ? tr("未保存 · 已选 {0} / {1}", selected.length, options.length) : tr("已选 {0} / {1}", selected.length, options.length)}
            </Typography.Text>
          </div>
          <div className="mcp-local-options">
            {options.map(({ key, title, detail, icon: Icon }) => (
              <label key={key}>
                <Icon size={17} aria-hidden="true" />
                <strong>{title}</strong>
                <span>{detail}</span>
                <Switch checked={selected.includes(key)} disabled={disabled} aria-label={title}
                  onChange={checked => toggleScope(key, checked)} />
              </label>
            ))}
          </div>
        </div>
        <footer>
          <span><ShieldCheck size={15} aria-hidden="true" />{hint}</span>
          {current && dirty && <Button disabled={disabled} onClick={() => setDraft(undefined)}>{tr("取消")}</Button>}
          <Button type="primary" icon={!current && <Plus size={16} />} loading={busy === "save"}
            disabled={disabled || !dirty || selected.length === 0}
            onClick={() => void write("save", { enabled: current?.enabled ?? true, scopes: selected })}>
            {current ? tr("保存权限") : tr("生成并启用 ID")}
          </Button>
        </footer>
      </section>
      <ScopedModal title={tr("删除本机 MCP ID？")} open={active && !!current && deleting === base}
        okText={tr("确认删除")} okButtonProps={{ danger: true, disabled }}
        cancelText={tr("取消")} confirmLoading={busy === "delete"}
        onCancel={() => setDeleting(undefined)} onOk={() => void write("delete", null)}>
        {tr("删除后，此 ID 将无法再申请本机操作。重新生成会得到新的 ID，已保存的连接、密钥和服务器授权均会保留。")}
      </ScopedModal>
    </PanelData>
  );
}
