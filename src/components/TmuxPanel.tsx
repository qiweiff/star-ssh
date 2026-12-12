import { useCallback, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { usePanelData } from "../hooks/usePanelData";
import { PanelData, PanelEmpty } from "./PanelData";
import {
  App as AntApp,
  Button,
  Collapse,
  Input,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import { MousePointer2, Plus, RefreshCw, Search, SquarePen, TerminalSquare, X } from "lucide-react";
import type { ConnectionPayload, TmuxSessionInfo, TmuxStatus, TmuxWindowInfo } from "../types";
import { useScopedModal } from "../utils/tabScopedModal";

type TmuxPanelProps = {
  connection: ConnectionPayload;
  onAttach: (session: TmuxSessionInfo) => void;
  onInstall: () => void;
  onCreateSession: (session: string) => void;
};

const TMUX_REFRESH_MS = 3_000;

export function TmuxPanel({ connection, onAttach, onInstall, onCreateSession }: TmuxPanelProps) {
  const { message } = AntApp.useApp();
  const modal = useScopedModal();
  const [windows, setWindows] = useState<Record<string, TmuxWindowInfo[]>>({});
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [keyword, setKeyword] = useState("");
  const readSessions = useCallback(async () => {
    const tmuxStatus = await invoke<TmuxStatus>("tmux_status", { request: { connection } });
    const sessions = tmuxStatus.installed
      ? await invoke<TmuxSessionInfo[]>("tmux_list", { request: { connection } })
      : [];
    return { tmuxStatus, sessions, lastUpdatedAt: Date.now() };
  }, [connection]);
  const state = usePanelData(connection, readSessions, { pollMs: autoRefresh ? TMUX_REFRESH_MS : undefined });
  const { tmuxStatus, sessions, lastUpdatedAt } = state.data ?? {};

  const filteredSessions = useMemo(() => {
    const value = keyword.trim().toLowerCase();
    if (!value) return sessions ?? [];
    return (sessions ?? []).filter((session) => session.name.toLowerCase().includes(value));
  }, [keyword, sessions]);

  async function loadWindows(session: TmuxSessionInfo) {
    try {
      const result = await invoke<TmuxWindowInfo[]>("tmux_windows", {
        request: { connection, session: session.name, socket: session.socket },
      });
      setWindows((items) => ({ ...items, [tmuxSessionKey(session)]: result }));
    } catch (error) {
      message.error(String(error));
    }
  }

  function createWindow(session: TmuxSessionInfo) {
    let name = "";
    let command = "";
    modal.confirm({
      title: `创建窗口: ${session.name}`,
      className: "tmux-action-modal",
      icon: null,
      content: (
        <Space className="tmux-modal-form" direction="vertical">
          <Input placeholder="窗口名" onChange={(event) => { name = event.target.value; }} />
          <Input placeholder="命令，可留空" onChange={(event) => { command = event.target.value; }} />
        </Space>
      ),
      okText: "创建",
      cancelText: "取消",
      onOk: async () => {
        await invoke("tmux_window_create", {
          request: { connection, session: session.name, socket: session.socket, windowName: name || "shell", command },
        });
        await loadWindows(session);
        await state.refresh();
      },
    });
  }

  function createSession() {
    let name = `star-${Date.now().toString(36)}`;
    const submit = () => {
      if (!name) return;
      onCreateSession(name);
      message.info(`已打开终端创建 tmux 会话: ${name}`);
      window.setTimeout(() => void state.refresh(), 1_200);
    };
    const instance = modal.confirm({
      title: "新建 tmux 会话",
      className: "tmux-action-modal",
      icon: null,
      content: (
        <div className="tmux-modal-form">
          <Input
            defaultValue={name}
            onPressEnter={() => {
              submit();
              instance.destroy();
            }}
            onChange={(event) => { name = event.target.value.trim(); }}
          />
        </div>
      ),
      okText: "创建",
      cancelText: "取消",
      onOk: submit,
    });
  }

  async function renameWindow(session: TmuxSessionInfo, window: TmuxWindowInfo) {
    let name = window.name;
    const submit = async () => {
      await invoke("tmux_window_rename", { request: { connection, session: session.name, socket: session.socket, window: window.index, name } });
      await loadWindows(session);
    };
    const instance = modal.confirm({
      title: `重命名窗口 ${window.index}`,
      className: "tmux-action-modal",
      icon: null,
      content: (
        <div className="tmux-modal-form">
          <Input
            defaultValue={window.name}
            onPressEnter={() => {
              void submit().then(() => instance.destroy());
            }}
            onChange={(event) => { name = event.target.value; }}
          />
        </div>
      ),
      okText: "保存",
      cancelText: "取消",
      onOk: submit,
    });
  }

  async function killWindow(session: TmuxSessionInfo, window: TmuxWindowInfo) {
    modal.confirm({
      title: `删除窗口 ${session.name}:${window.index}？`,
      content: window.name,
      okText: "删除",
      okButtonProps: { danger: true },
      cancelText: "取消",
      onOk: async () => {
        await invoke("tmux_window_kill", { request: { connection, session: session.name, socket: session.socket, window: window.index } });
        await loadWindows(session);
        await state.refresh();
      },
    });
  }

  async function selectWindow(session: TmuxSessionInfo, window: TmuxWindowInfo) {
    await invoke("tmux_window_select", { request: { connection, session: session.name, socket: session.socket, window: window.index } });
    await loadWindows(session);
  }

  return (
    <section className="workspace-panel workspace-panel-framed tmux-panel">
      <div className="tmux-toolbar">
        <Typography.Text strong>Tmux</Typography.Text>
        <Input
          size="small"
          prefix={<Search size={14} />}
          placeholder="搜索会话"
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
        />
        <Space size={8}>
          {sessions && <Typography.Text type="secondary">{sessions.length} 个会话</Typography.Text>}
          {lastUpdatedAt ? (
            <Tooltip title={new Date(lastUpdatedAt).toLocaleString()}>
              <Typography.Text type="secondary">
                {new Date(lastUpdatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
              </Typography.Text>
            </Tooltip>
          ) : null}
          <Tooltip title="自动刷新会话列表">
            <Switch size="small" checked={autoRefresh} onChange={setAutoRefresh} />
          </Tooltip>
          {tmuxStatus?.installed ? (
            <Button size="small" icon={<Plus size={14} />} onClick={() => createSession()}>新建会话</Button>
          ) : tmuxStatus && (
            <Button size="small" onClick={onInstall}>安装 tmux</Button>
          )}
          <Tooltip title="刷新">
            <Button size="small" icon={<RefreshCw size={14} />} loading={state.loading} onClick={() => void state.refresh()} />
          </Tooltip>
        </Space>
      </div>

      <PanelData state={state}>
        {filteredSessions.length === 0 ? (
          <div className="tmux-empty-state">
            <PanelEmpty action={tmuxStatus?.installed ? (
              <Space>
                <Button type="primary" icon={<Plus size={14} />} onClick={() => createSession()}>
                  新建会话
                </Button>
                <Button onClick={() => void state.refresh()}>刷新</Button>
              </Space>
            ) : (
              <Button type="primary" onClick={onInstall}>安装 tmux</Button>
            )}>
              {tmuxStatus?.installed
                ? (keyword.trim() ? "没有匹配的会话" : "tmux 已安装，暂无会话")
                : "远端未安装 tmux"}
            </PanelEmpty>
          </div>
        ) : (
          <div className="tmux-session-list">
            {filteredSessions.map((session) => {
              const sessionKey = tmuxSessionKey(session);
              return (
                <article className="tmux-session" key={sessionKey}>
                  <div className="tmux-session-header">
                    <Space size={8}>
                      <Tag color={session.attached ? "processing" : "default"}>{session.attached ? "attached" : "detached"}</Tag>
                      <Typography.Text strong>{session.name}</Typography.Text>
                      <Typography.Text type="secondary">{session.windows} 窗口</Typography.Text>
                    </Space>
                    <Space size={6}>
                      <Tooltip title="打开终端并 Attach">
                        <Button size="small" icon={<TerminalSquare size={14} />} onClick={() => onAttach(session)} />
                      </Tooltip>
                    </Space>
                  </div>
                  <Collapse
                    ghost
                    size="small"
                    onChange={() => void loadWindows(session)}
                    items={[{
                      key: "windows",
                      label: "窗口",
                      children: (
                        <>
                          <Button size="small" icon={<Plus size={14} />} onClick={() => createWindow(session)}>创建窗口</Button>
                          <Table<TmuxWindowInfo>
                            size="small"
                            rowKey="index"
                            pagination={false}
                            dataSource={windows[sessionKey] ?? []}
                            columns={[
                              { title: "#", dataIndex: "index", width: 48 },
                              { title: "名称", dataIndex: "name", ellipsis: true, render: (value, row) => <Space><span>{value}</span>{row.active ? <Tag color="success">active</Tag> : null}</Space> },
                              { title: "命令", dataIndex: "command", ellipsis: true },
                              {
                                title: "操作",
                                width: 96,
                                render: (_, row) => (
                                  <Space size={4}>
                                    <Button size="small" icon={<MousePointer2 size={13} />} disabled={row.active} onClick={() => void selectWindow(session, row)} />
                                    <Button size="small" icon={<SquarePen size={13} />} onClick={() => void renameWindow(session, row)} />
                                    <Button size="small" danger icon={<X size={13} />} onClick={() => void killWindow(session, row)} />
                                  </Space>
                                ),
                              },
                            ]}
                          />
                        </>
                      ),
                    }]}
                  />
                </article>
              );
            })}
          </div>
        )}
      </PanelData>
    </section>
  );
}

function tmuxSessionKey(session: TmuxSessionInfo) {
  return `${session.socket}:${session.name}`;
}
