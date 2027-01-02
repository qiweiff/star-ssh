import { localizeMessage, tr } from "../i18n";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { App, Button, Checkbox, Input, Popover, Tooltip } from "antd";
import {
  Activity, ChevronLeft, ChevronRight, Code2, Container, FileCheck2, HardDrive,
  ListChecks, MemoryStick, Play, RefreshCw, Settings2, SquareTerminal, Terminal, X,
} from "lucide-react";
import type { PanelDataStatus } from "../hooks/usePanelData";
import type { ScriptLibraryItem } from "../types";
import { readStoredValue, writeStoredValue } from "../utils/appStorage";
import { needsScriptDraft, needsScriptPreview, orderScripts, scriptLines, selectedScript } from "../utils/scriptLibrary";
import { PanelData } from "./PanelData";

const favoriteKey = "terminal:favorite-scripts";

export type TerminalScripts = {
  open: boolean;
  state: PanelDataStatus<ScriptLibraryItem[]>;
  serverName: string;
  terminalName: string;
  sessionId: string | null;
  draft?: string;
  onDraftChange: (content: string | undefined) => void;
  onOpenChange: (open: boolean) => void;
  onManage: () => void;
  onSend: (content: string, action: "fill" | "execute") => Promise<void>;
};

type LibraryProps = TerminalScripts & {
  onFocusTerminal: () => void;
};

function scriptIcon(script: ScriptLibraryItem) {
  if (/[\r\n]/.test(script.content)) return ListChecks;
  switch (script.content.trim().split(/\s+/)[0]) {
    case "df": case "du": case "lsblk": return HardDrive;
    case "docker": case "podman": return Container;
    case "nginx": return FileCheck2;
    case "free": return MemoryStick;
    case "uptime": case "top": case "htop": return Activity;
    default: return Terminal;
  }
}

function ScriptTarget({ serverName, terminalName }: Pick<TerminalScripts, "serverName" | "terminalName">) {
  return (
    <Tooltip title={`${serverName} · ${terminalName}`}>
      <span className="terminal-script-target">
        <SquareTerminal size={15} />
        <span>{serverName}</span> · <strong>{terminalName}</strong>
      </span>
    </Tooltip>
  );
}

export function TerminalScriptLibrary({ inline, ...props }: LibraryProps & { inline: boolean }) {
  const { open, onOpenChange } = props;
  const trigger = useRef<HTMLButtonElement>(null);
  const [maxHeight, setMaxHeight] = useState(410);
  useLayoutEffect(() => {
    if (!open) return;
    // Leave room for the arrow and outer margin, including when the popover flips.
    function measure() {
      const rect = trigger.current?.getBoundingClientRect();
      if (rect) setMaxHeight(Math.min(410, Math.max(rect.top, window.innerHeight - rect.bottom) - 28));
    }
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [open, inline]);

  return (
    <Popover
      classNames={{ container: "terminal-script-popup" }}
      placement={inline ? "top" : "bottom"}
      trigger="click"
      open={open}
      onOpenChange={onOpenChange}
      destroyOnHidden
      content={<ScriptPicker {...props} maxHeight={maxHeight} />}
    >
      <Tooltip title={open ? null : tr("脚本库")} trigger="hover">
        <Button
          ref={trigger}
          type={inline ? "text" : "default"}
          size="small"
          aria-label={tr("脚本库")}
          aria-haspopup="dialog"
          aria-expanded={open}
          className={open ? "terminal-script-trigger-active" : undefined}
        >
          <Code2 size={16} />
        </Button>
      </Tooltip>
    </Popover>
  );
}

function ScriptPicker(props: LibraryProps & { maxHeight: number }) {
  const { message } = App.useApp();
  const { state, onOpenChange, onFocusTerminal, onManage, draft, sessionId } = props;
  const [openedSession] = useState(sessionId);
  useLayoutEffect(() => {
    if (props.open && sessionId !== openedSession) onOpenChange(false);
  }, [props.open, sessionId, openedSession, onOpenChange]);
  const [favorites, setFavorites] = useState<string[]>(() => {
    const ids = readStoredValue<unknown>(favoriteKey, []);
    return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
  });
  const [editing, setEditing] = useState<string[]>();
  const items = useMemo(() => orderScripts(state.data, favorites), [state.data, favorites]);
  const [choice, setChoice] = useState(() => {
    const first = items[0];
    return first && !needsScriptPreview(first.content) ? first : undefined;
  });
  const selected = selectedScript(items, choice);
  const preview = selected && needsScriptPreview(selected.content);
  const enabled = Boolean(selected && sessionId && state.loaded && !state.loading && !state.error);
  const fillHint = !sessionId ? tr("终端未连接") : draft !== undefined ? tr("请先执行或取消当前草稿")
    : selected && needsScriptDraft(selected.content) ? tr("填入本地草稿，编辑后再执行") : tr("只填入命令，不发送回车");
  const root = useRef<HTMLDivElement>(null);

  function close() {
    onOpenChange(false);
    onFocusTerminal();
  }

  useEffect(() => {
    if (!props.open) return;
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (editing) setEditing(undefined);
      else close();
    }
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  });

  useEffect(() => {
    const panel = root.current;
    if (!props.open || !panel) return;
    const focus = panel.querySelector<HTMLElement>(editing ? "input" : preview
      ? ".terminal-script-back" : ".terminal-script-item[aria-pressed=true]");
    (focus ?? panel.querySelector<HTMLElement>(".terminal-script-item") ?? panel).focus({ preventScroll: true });
  }, [props.open, Boolean(editing), Boolean(preview)]);

  function send(action: "fill" | "execute") {
    if (!selected || !enabled) return;
    if (action === "fill" && needsScriptDraft(selected.content)) {
      onOpenChange(false);
      props.onDraftChange(selected.content);
      return;
    }
    close();
    void props.onSend(selected.content, action).catch((error) => message.error(localizeMessage(String(error))));
  }

  function saveFavorites() {
    if (!editing) return;
    const ids = items.filter((item) => editing.includes(item.id)).map((item) => item.id);
    if (!writeStoredValue(favoriteKey, ids)) message.warning(tr("无法保存本机常用脚本"));
    setFavorites(ids);
    setEditing(undefined);
  }

  return (
    <div className="terminal-script-library" role="dialog" aria-label={tr("终端脚本库")} tabIndex={-1} ref={root}
      style={{ maxHeight: props.maxHeight }}>
      <div className="terminal-script-header">
        <Code2 size={17} />
        <strong>{editing ? tr("常用脚本") : tr("脚本库")}</strong>
        {editing ? (
          <Tooltip title={tr("刷新脚本库")}>
            <Button type="text" size="small" aria-label={tr("刷新脚本库")} icon={<RefreshCw size={15} />}
              loading={state.loading} onClick={() => void state.refresh()} />
          </Tooltip>
        ) : (
          <Tooltip title={tr("设置常用脚本")}>
            <Button type="text" size="small" aria-label={tr("设置常用脚本")} icon={<Settings2 size={16} />}
              onClick={() => setEditing(favorites)} />
          </Tooltip>
        )}
        <Tooltip title={tr("收起脚本库")}>
          <Button type="text" size="small" aria-label={tr("收起脚本库")} icon={<X size={16} />} onClick={close} />
        </Tooltip>
      </div>
      <div className="terminal-script-body">
        <PanelData state={state} label={tr("正在读取脚本库")} layout="list" empty={items.length ? undefined : tr("暂无脚本")}>
          {editing ? (
            items.map(({ id, name }) => (
              <Checkbox key={id} className="terminal-script-favorite" checked={editing.includes(id)}
                onChange={(e) => setEditing(e.target.checked ? [...editing, id] : editing.filter((item) => item !== id))}>
                {name}
              </Checkbox>
            ))
          ) : preview ? (
            <div className="terminal-script-detail">
              <Button className="terminal-script-back" type="text" size="small" icon={<ChevronLeft size={14} />}
                onClick={() => setChoice(undefined)}>{tr("全部脚本")}</Button>
              <strong>{selected.name}</strong>
              {selected.description && <span>{selected.description}</span>}
              <pre>{selected.content}</pre>
            </div>
          ) : (
            <div className="terminal-script-list" onKeyDown={(e) => {
              if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
              e.preventDefault();
              const rows = Array.from(e.currentTarget.querySelectorAll("button"));
              const next = rows.indexOf(e.target as HTMLButtonElement) + (e.key === "ArrowDown" ? 1 : -1);
              rows[(next + rows.length) % rows.length]?.focus();
            }}>
              {items.map((item) => {
                const Icon = scriptIcon(item);
                const count = scriptLines(item.content).length;
                const hasPreview = needsScriptPreview(item.content);
                return (
                  <Tooltip key={item.id} trigger="hover" mouseEnterDelay={0.6} title={(
                    <>
                      <div>{item.name}</div>
                      {item.description && <div>{item.description}</div>}
                      {!hasPreview && <code>{item.content}</code>}
                    </>
                  )}>
                    <button type="button" className="terminal-script-item" aria-pressed={selected === item}
                      onClick={() => setChoice(item)}>
                      <Icon size={15} />
                      <span>{item.name}</span>
                      {count > 1 ? <span>{tr("{0} 行", count)}</span> : <code>{item.content}</code>}
                      {hasPreview && <ChevronRight size={14} />}
                    </button>
                  </Tooltip>
                );
              })}
            </div>
          )}
        </PanelData>
        {!editing && choice && !selected && <div role="status">{tr("脚本已变更，请重新选择。")}</div>}
      </div>
      <div className="terminal-script-actions">
        {editing || !items.length ? (
          <>
            <Button type="link" size="small" onClick={() => { onOpenChange(false); onManage(); }}>{tr("管理脚本")}</Button>
            {editing && <>
              <Button size="small" onClick={() => setEditing(undefined)}>{tr("取消")}</Button>
              <Button size="small" type="primary" disabled={!state.loaded || state.loading} onClick={saveFavorites}>{tr("完成")}</Button>
            </>}
          </>
        ) : (
          <>
            <ScriptTarget {...props} />
            <Tooltip title={fillHint}>
              <Button size="small" disabled={!enabled || draft !== undefined} onClick={() => send("fill")}>{tr("填入")}</Button>
            </Tooltip>
            <Tooltip title={!sessionId ? tr("终端未连接") : tr("逐行发送到当前终端并执行")}>
              <Button size="small" type="primary" icon={<Play size={13} />} disabled={!enabled}
                onClick={() => send("execute")}>{tr("执行脚本")}</Button>
            </Tooltip>
          </>
        )}
      </div>
    </div>
  );
}

export function TerminalScriptDraft({ scripts, content, onClose }: {
  scripts: TerminalScripts;
  content: string;
  onClose: () => void;
}) {
  const { message } = App.useApp();
  return (
    <div className="terminal-script-draft">
      <Input.TextArea autoFocus aria-label={tr("本地脚本草稿")} value={content} onChange={(e) => scripts.onDraftChange(e.target.value)}
        autoSize={{ minRows: 1, maxRows: 5 }} onKeyDown={(e) => {
          if (e.key === "Escape") { e.stopPropagation(); onClose(); }
        }} />
      <div className="terminal-script-actions">
        <span className="terminal-script-draft-label">{tr("本地草稿")}</span>
        <ScriptTarget {...scripts} />
        <Button size="small" onClick={onClose}>{tr("取消")}</Button>
        <Button size="small" type="primary" icon={<Play size={13} />} disabled={!content.trim() || !scripts.sessionId}
          onClick={() => {
            onClose();
            void scripts.onSend(content, "execute").catch((error) => message.error(localizeMessage(String(error))));
          }}>{tr("执行脚本")}</Button>
      </div>
    </div>
  );
}
