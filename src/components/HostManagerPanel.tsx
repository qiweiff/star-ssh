import { tr } from "../i18n";
import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { usePanelData } from "../hooks/usePanelData";
import { PanelData, PanelEmpty } from "./PanelData";
import { App as AntApp, Button, Checkbox, Input, Space, Typography } from "antd";
import { useScopedModal } from "../utils/tabScopedModal";
import { Plus, RefreshCw, Save, Trash2 } from "lucide-react";
import type { ConnectionPayload } from "../types";
import { fileWriteErrorMessage } from "../utils/remoteFileActions";

const HOSTS_PATH = "/etc/hosts";

type HostManagerPanelProps = {
  connection: ConnectionPayload;
};

type HostLine =
  | {
      id: string;
      kind: "entry";
      enabled: boolean;
      ip: string;
      hostnames: string;
      comment: string;
    }
  | {
      id: string;
      kind: "raw";
      raw: string;
    };

type HostEntry = Extract<HostLine, { kind: "entry" }>;

export function HostManagerPanel({ connection }: HostManagerPanelProps) {
  const { message } = AntApp.useApp();
  const modal = useScopedModal();
  const [lines, setLines] = useState<HostLine[]>([]);
  const [baseline, setBaseline] = useState({ raw: "", displayed: "" });
  const [saving, setSaving] = useState(false);
  const entries = useMemo(() => lines.filter((line): line is HostEntry => line.kind === "entry"), [lines]);

  const readHosts = useCallback(async () => {
    const content = await invoke<string>("file_read", { request: { connection, path: HOSTS_PATH } });
    return { lines: parseHosts(content), content };
  }, [connection]);
  const state = usePanelData(connection, readHosts);
  const dirty = state.loaded && serializeHosts(lines) !== baseline.displayed;

  useEffect(() => {
    if (state.data === undefined) return;
    setLines(state.data.lines);
    setBaseline({ raw: state.data.content, displayed: serializeHosts(state.data.lines) });
  }, [state.data]);

  async function saveHosts() {
    const invalid = entries.find((entry) => !entry.ip.trim() || !entry.hostnames.trim());
    if (invalid) {
      message.error(tr("IP 和主机名不能为空"));
      return;
    }

    const content = serializeHosts(lines);
    setSaving(true);
    try {
      await invoke("file_write", {
        request: { connection, path: HOSTS_PATH, content, expectedContent: baseline.raw },
      });
      setBaseline({ raw: content, displayed: content });
      message.success(tr("hosts 已保存"));
    } catch (error) {
      message.error(fileWriteErrorMessage(error));
    } finally {
      setSaving(false);
    }
  }

  function updateEntry(id: string, patch: Partial<HostEntry>) {
    setLines((items) =>
      items.map((item) =>
        item.kind === "entry" && item.id === id ? { ...item, ...patch } : item,
      ),
    );
  }

  function addEntry() {
    setLines((items) => [
      ...items,
      {
        id: crypto.randomUUID(),
        kind: "entry",
        enabled: true,
        ip: "",
        hostnames: "",
        comment: "",
      },
    ]);
  }

  function deleteEntry(id: string) {
    setLines((items) => items.filter((item) => item.id !== id));
  }

  async function refreshHosts() {
    if (saving || state.loading) return;
    if (!dirty || await modal.confirm({ title: tr("放弃本次编辑并读取最新 hosts？"), okText: tr("重新加载"), cancelText: tr("继续编辑") })) {
      await state.refresh();
    }
  }

  return (
    <section className="workspace-panel host-manager-panel">
      <div className="host-manager-toolbar">
        <div className="host-manager-title">
          <Typography.Text strong>{tr("host 管理器")}</Typography.Text>
          <Typography.Text type="secondary">{HOSTS_PATH}</Typography.Text>
        </div>
        <Space>
          <Button size="small" icon={<Plus size={14} />} disabled={!state.loaded || state.loading} onClick={addEntry}>
            {tr("新增")}
          </Button>
          <Button
            size="small"
            icon={<RefreshCw size={14} />}
            loading={state.loading}
            disabled={saving}
            onClick={refreshHosts}
          >
            {tr("刷新")}
          </Button>
          <Button
            size="small"
            type="primary"
            icon={<Save size={14} />}
            disabled={!state.loaded || state.loading || !dirty}
            loading={saving}
            onClick={() => void saveHosts()}
          >
            {tr("保存")}
          </Button>
        </Space>
      </div>

      <PanelData state={{ ...state, refresh: refreshHosts }} retryDisabled={saving} label={tr("正在读取 hosts 文件")} layout="editor">
        <div className="host-manager-grid" aria-busy={state.loading}>
          <div className="host-manager-row host-manager-header">
            <span>{tr("启用")}</span>
            <span>IP</span>
            <span>{tr("主机名")}</span>
            <span>{tr("备注")}</span>
            <span />
          </div>
          <div className="host-manager-body">
            {entries.length === 0 ? (
              <PanelEmpty>{tr("暂无 hosts 记录")}</PanelEmpty>
            ) : null}
            {entries.map((entry) => (
              <div className="host-manager-row" key={entry.id}>
                <Checkbox
                  disabled={state.loading}
                  checked={entry.enabled}
                  onChange={(event) => updateEntry(entry.id, { enabled: event.target.checked })}
                />
                <Input
                  readOnly={state.loading}
                  size="small"
                  value={entry.ip}
                  placeholder="127.0.0.1"
                  status={!entry.ip.trim() ? "error" : undefined}
                  onChange={(event) => updateEntry(entry.id, { ip: event.target.value })}
                />
                <Input
                  readOnly={state.loading}
                  size="small"
                  value={entry.hostnames}
                  placeholder="localhost example.local"
                  status={!entry.hostnames.trim() ? "error" : undefined}
                  onChange={(event) => updateEntry(entry.id, { hostnames: event.target.value })}
                />
                <Input
                  readOnly={state.loading}
                  size="small"
                  value={entry.comment}
                  placeholder={tr("备注")}
                  onChange={(event) => updateEntry(entry.id, { comment: event.target.value })}
                />
                <Button
                  size="small"
                  type="text"
                  danger
                  aria-label={tr("删除")}
                  icon={<Trash2 size={14} />}
                  disabled={state.loading}
                  onClick={() => deleteEntry(entry.id)}
                />
              </div>
            ))}
          </div>
        </div>
      </PanelData>
    </section>
  );
}

function parseHosts(content: string): HostLine[] {
  return content.split(/\r?\n/).map((line, index) => parseHostLine(line, index));
}

function parseHostLine(line: string, index: number): HostLine {
  const id = `${index}-${crypto.randomUUID()}`;
  const trimmed = line.trim();
  if (!trimmed) {
    return { id, kind: "raw", raw: line };
  }

  const enabled = !trimmed.startsWith("#");
  const uncommented = enabled ? line : trimmed.slice(1).trimStart();
  const parsed = parseHostEntry(uncommented);
  if (!parsed) {
    return { id, kind: "raw", raw: line };
  }

  return {
    id,
    kind: "entry",
    enabled,
    ...parsed,
  };
}

function parseHostEntry(line: string) {
  const [body, ...commentParts] = line.split("#");
  const tokens = body.trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 2 || !looksLikeIpAddress(tokens[0])) {
    return null;
  }

  return {
    ip: tokens[0],
    hostnames: tokens.slice(1).join(" "),
    comment: commentParts.join("#").trim(),
  };
}

function serializeHosts(lines: HostLine[]) {
  return normalizeTrailingNewline(
    lines
      .map((line) => {
        if (line.kind === "raw") {
          return line.raw;
        }
        const body = `${line.ip.trim()}\t${line.hostnames.trim()}${line.comment.trim() ? ` # ${line.comment.trim()}` : ""}`;
        return line.enabled ? body : `# ${body}`;
      })
      .join("\n"),
  );
}

function normalizeTrailingNewline(content: string) {
  return `${content.replace(/\r\n/g, "\n").replace(/\n*$/, "")}\n`;
}

function looksLikeIpAddress(value: string) {
  return /^[0-9a-fA-F:.]+(%[\w.-]+)?$/.test(value);
}
