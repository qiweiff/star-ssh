import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { App, Button, Dropdown, Input, Popover, Space, Switch, Tooltip, Typography } from "antd";
import { Check, ChevronDown, ChevronRight, Ellipsis, Plus, RefreshCw, Search, SquarePen, TerminalSquare, X } from "lucide-react";
import { usePanelData } from "../hooks/usePanelData";
import type { ConnectionPayload, TerminalTab, TmuxSessionInfo, TmuxSnapshot } from "../types";
import { appErrorMessage } from "../utils/errors";
import { connectionTarget } from "../utils/terminalSessions";
import { useWorkspaceActive } from "../utils/workspaceActivity";
import { tmuxTerminals } from "../workspace/tmux";
import { PanelData, PanelEmpty } from "./PanelData";
import { TmuxDialog, type TmuxAction, type TmuxFields } from "./TmuxDialog";

type TmuxPanelProps = {
  connection: ConnectionPayload;
  tabs: TerminalTab[];
  onAttach: (session: TmuxSessionInfo, sessions: TmuxSessionInfo[]) => void;
  onInstall: () => void;
};

function subscribeVisibility(notify: () => void) {
  document.addEventListener("visibilitychange", notify);
  return () => document.removeEventListener("visibilitychange", notify);
}

function useTmuxSessions(connection: ConnectionPayload, autoRefresh: boolean) {
  const visible = useSyncExternalStore(subscribeVisibility, () => !document.hidden);
  const active = useWorkspaceActive() && visible;
  const read = useCallback(async () => {
    const snapshot = await invoke<TmuxSnapshot>("tmux_list", { request: { connection } });
    return { ...snapshot, updatedAt: Date.now() };
  }, [connection]);
  const state = usePanelData(connectionTarget(connection), read, {
    auto: false,
    pollMs: active && autoRefresh ? 3000 : undefined,
  });
  const { refresh } = state;
  useEffect(() => {
    if (active) void refresh();
  }, [active, refresh]);
  return { ...state, read };
}

export function TmuxPanel({ connection, tabs, onAttach, onInstall }: TmuxPanelProps) {
  const { message } = App.useApp();
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [keyword, setKeyword] = useState("");
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});
  const [action, setAction] = useState<TmuxAction>();
  const [busy, setBusy] = useState(false);
  const state = useTmuxSessions(connection, autoRefresh);
  const { sessions = [], installed, updatedAt } = state.data ?? {};
  const local = tmuxTerminals(tabs, connectionTarget(connection), sessions);
  const matches = sessions.filter((session) => session.name.toLowerCase().includes(keyword.trim().toLowerCase()));
  const lastUpdated = updatedAt ? `上次刷新 ${new Date(updatedAt).toLocaleTimeString()}` : "尚未刷新";

  function expand(id: number, open: boolean) {
    setExpanded((current) => ({ ...current, [id]: open }));
  }

  async function perform(
    change: TmuxAction | { kind: "enter"; session: TmuxSessionInfo },
    fields?: TmuxFields,
  ) {
    if (busy) return;
    setBusy(true);
    let changed = false;
    try {
      if (change.kind === "session") {
        const name = fields?.name?.trim();
        if (!name) return;
        const created = await invoke<TmuxSessionInfo>("tmux_session_create", { request: { connection, name } });
        changed = true;
        setKeyword("");
        expand(created.id, true);
        setAction(undefined);
        if (!fields?.background) onAttach(created, [created]);
        return;
      }

      // An external client can move or remove windows even while polling is paused.
      const latest = await state.read();
      state.setData(latest);
      const session = latest.sessions.find((s) => s.id === change.session.id && s.serverPid === change.session.serverPid);
      if (!session) {
        setAction(undefined);
        throw new Error("原会话已结束，请重新选择");
      }
      if (change.kind === "enter") {
        onAttach(session, latest.sessions);
        return;
      }
      const request = { connection, session: session.id };
      if (change.kind === "window") {
        await invoke("tmux_window_create", {
          request: { ...request, windowName: fields?.name?.trim() || "shell", command: fields?.command ?? "" },
        });
        changed = true;
        expand(session.id, true);
        setAction(undefined);
        return;
      }

      const window = session.windows.find((item) => item.id === change.window.id);
      if (!window) {
        setAction(undefined);
        throw new Error("原窗口已关闭，请重新选择");
      }
      const target = { ...request, window: window.id };
      if (change.kind === "select") {
        if (!window.active) {
          const client = tmuxTerminals(tabs, connectionTarget(connection), latest.sessions).get(session.id);
          if (!fields && session.clientPids.some((pid) => pid !== client?.clientPid)) {
            setAction({ kind: "select", session, window });
            return;
          }
          await invoke("tmux_window_select", { request: target });
          changed = true;
        }
        setAction(undefined);
        onAttach(session, latest.sessions);
        return;
      }
      if (change.kind === "rename") {
        await invoke("tmux_window_rename", { request: { ...target, name: fields?.name?.trim() } });
      } else {
        if (session.windows.length === 1 && change.session.windows.length !== 1) {
          setAction({ kind: "close", session, window });
          return;
        }
        await invoke("tmux_window_kill", { request: target });
      }
      changed = true;
      setAction(undefined);
    } catch (error) {
      message.error(appErrorMessage(error));
    } finally {
      setBusy(false);
      if (changed) void state.refresh();
    }
  }

  return (
    <section className="workspace-panel workspace-panel-framed tmux-panel" aria-label="Tmux 会话">
      <div className="tmux-toolbar">
        <Input
          prefix={<Search size={15} aria-hidden="true" />}
          placeholder="搜索会话"
          aria-label="搜索会话"
          allowClear
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
        />
        <Space.Compact>
          <Tooltip title={`刷新会话和窗口 · ${lastUpdated}`}>
            <Button
              icon={<RefreshCw size={15} />}
              aria-label="刷新会话和窗口"
              loading={state.loading}
              onClick={() => void state.refresh()}
            />
          </Tooltip>
          <Popover
            trigger="click"
            placement="bottomRight"
            content={(
              <Space orientation="vertical" size={6}>
                <Space>
                  <Switch size="small" aria-label="每 3 秒自动刷新" checked={autoRefresh} onChange={setAutoRefresh} />
                  每 3 秒自动刷新
                </Space>
                <Typography.Text type="secondary">{lastUpdated}</Typography.Text>
              </Space>
            )}
          >
            <Button className="tmux-refresh-options" icon={<ChevronDown size={13} />} aria-label="刷新设置" />
          </Popover>
        </Space.Compact>
        {installed !== false && (
          <Button type="primary" icon={<Plus size={15} />} disabled={!installed || busy} onClick={() => setAction({ kind: "session" })}>
            新建会话
          </Button>
        )}
      </div>
      <div className="tmux-session-list">
        <PanelData state={state}>
          {!installed ? (
            <PanelEmpty action={<Button type="primary" onClick={onInstall}>安装 tmux</Button>}>远端未安装 tmux</PanelEmpty>
          ) : !matches.length ? (
            <PanelEmpty>{keyword.trim() ? "没有匹配的会话" : "暂无会话"}</PanelEmpty>
          ) : matches.map((session) => {
            const opened = local.has(session.id);
            const attached = session.clientPids.length > 0;
            const open = expanded[session.id] ?? (sessions.length === 1 || attached || opened);
            const stateLabel = opened ? "本机已打开" : attached ? "有连接" : "后台运行";
            const Chevron = open ? ChevronDown : ChevronRight;
            return (
              <article key={session.id} className="tmux-session">
                <div className="tmux-session-header">
                  <Tooltip title={`${session.name} · ${session.windows.length} 个窗口`}>
                    <button
                      type="button"
                      className="tmux-session-toggle"
                      aria-expanded={open}
                      onClick={() => expand(session.id, !open)}
                    >
                      <Chevron size={15} aria-hidden="true" />
                      <strong>{session.name}</strong>
                      <span className="tmux-count">{session.windows.length} 个窗口</span>
                    </button>
                  </Tooltip>
                  <span className="tmux-status" data-state={opened ? "local" : attached ? "attached" : "background"}>
                    {stateLabel}
                  </span>
                  <Tooltip title={opened ? "转到已打开的终端" : "在右侧终端进入会话"}>
                    <Button
                      color="primary"
                      variant="filled"
                      icon={<TerminalSquare size={15} />}
                      disabled={busy}
                      onClick={() => void perform({ kind: "enter", session })}
                    >
                      {opened ? "转到" : "进入"}
                    </Button>
                  </Tooltip>
                  <Tooltip title="新建窗口">
                    <Button
                      type="text"
                      icon={<Plus size={16} />}
                      aria-label={`在「${session.name}」新建窗口`}
                      disabled={busy}
                      onClick={() => setAction({ kind: "window", session })}
                    />
                  </Tooltip>
                </div>
                {open && (
                  <div className="tmux-windows">
                    {session.windows.map((window) => {
                      const current = session.windows.length > 1 && window.active;
                      const command = window.command !== window.name ? window.command : "";
                      return (
                        <div className="tmux-window" key={window.id} data-current={current}>
                          <Tooltip title={`${opened ? "切换到" : "打开"} ${window.name}${command ? " · " + command : ""}`}>
                            <button type="button" className="tmux-window-open" disabled={busy} onClick={() => void perform({ kind: "select", session, window })}>
                              <span className="tmux-index">{window.index}</span>
                              <span className="tmux-window-name">{window.name}</span>
                              {command && <span className="tmux-command">{command}</span>}
                              {current && (
                                <span className="tmux-current">
                                  <Check size={14} aria-hidden="true" />{attached || opened ? "当前" : "默认进入"}
                                </span>
                              )}
                            </button>
                          </Tooltip>
                          <Dropdown
                            trigger={["click"]}
                            menu={{
                              items: [
                                { key: "rename", label: "重命名", icon: <SquarePen size={14} /> },
                                { key: "close", label: "关闭窗口", danger: true, icon: <X size={14} /> },
                              ],
                              onClick: ({ key }) => setAction({ kind: key === "rename" ? "rename" : "close", session, window }),
                            }}
                          >
                            <Button type="text" size="small" aria-label={`窗口「${window.name}」的更多操作`} icon={<Ellipsis size={16} />} disabled={busy} />
                          </Dropdown>
                        </div>
                      );
                    })}
                  </div>
                )}
              </article>
            );
          })}
        </PanelData>
      </div>
      {action && (
        <TmuxDialog
          action={action}
          sessions={sessions}
          busy={busy}
          onCancel={() => setAction(undefined)}
          onSubmit={(fields) => void perform(action, fields)}
        />
      )}
    </section>
  );
}
