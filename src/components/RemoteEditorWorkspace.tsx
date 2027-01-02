import { localizeMessage, tr } from "../i18n";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Button, Tooltip } from "antd";
import { AlertTriangle, Circle, FolderOpen, Maximize2, Minimize2, Save, X } from "lucide-react";
import { PanelLoading } from "./Loading";
import { FileTypeIcon } from "./FileTypeIcon";
import { languageForFile } from "../editor/languages";
import type { RemoteEditorAfterSave, RemoteFileEntry, RemoteFilePosition } from "../types";
import { parentRemotePath } from "../utils/remoteFiles";

const RemoteFileEditor = lazy(() =>
  import("./RemoteFileEditor").then((module) => ({ default: module.RemoteFileEditor })),
);

export type RemoteEditorFile = {
  file: RemoteFileEntry;
  content: string;
  savedContent: string;
  saving: boolean;
  problemCount: number;
  state: "ready" | "loading" | "blocked" | "large-confirm";
  canForceRead?: boolean;
  forceReadAfterConfirm?: boolean;
  readOnly?: boolean;
  detached?: boolean;
  notice?: string;
  detail?: string;
  afterSave?: RemoteEditorAfterSave;
};

export type EditorPosition = { lineNumber: number; column: number; eol: string; bom: boolean };

type RemoteEditorWorkspaceProps = {
  active: boolean;
  connected: boolean;
  focusRequest: number;
  targetPosition?: RemoteFilePosition;
  maximized: boolean;
  onMaximize: () => void;
  files: RemoteEditorFile[];
  activePath: string;
  onActiveChange: (path: string) => void;
  onChange: (path: string, content: string) => void;
  onClose: (path: string) => void;
  onContinueLargeFile: (path: string) => void;
  onForceRead: (path: string) => void;
  onOpenFolder: (path: string) => void;
  onProblemsChange: (path: string, count: number) => void;
  onSave: (path: string) => void;
};

function EditorTabs({ active, files, activePath, onActiveChange, onClose }: RemoteEditorWorkspaceProps) {
  const tab = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (active) tab.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active, activePath, files.length]);
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const { file } of files) {
    if (names.has(file.name)) duplicates.add(file.name);
    names.add(file.name);
  }

  return (
    <nav className="remote-editor-tabs" aria-label={tr("已打开的文件")}
      onWheel={(event) => {
        if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
        event.currentTarget.scrollLeft += event.deltaY;
      }}>
      {files.map(({ file, content, savedContent, problemCount, saving }) => {
        const selected = activePath === file.path;
        const dirty = content !== savedContent;
        return (
          <div key={file.path} ref={selected ? tab : undefined}
            className={`remote-editor-tab${selected ? " is-active" : ""}`}>
            <Tooltip title={file.path}>
              <button type="button" className="remote-editor-tab-label" aria-current={selected ? "page" : undefined}
                onClick={() => onActiveChange(file.path)}>
                <FileTypeIcon file={file} />
                <span className={problemCount ? "is-error" : undefined}>{file.name}</span>
                {duplicates.has(file.name) && <small>{parentRemotePath(file.path)}</small>}
                {problemCount > 0 && <b className="remote-editor-problems">{problemCount}</b>}
              </button>
            </Tooltip>
            <Tooltip title={dirty ? tr("关闭文件（有未保存修改）") : tr("关闭文件")}>
              <button type="button" className="remote-editor-tab-close" aria-label={tr("关闭") + " " + file.name}
                disabled={saving} onClick={() => onClose(file.path)}>
                {dirty && <Circle className="remote-editor-dirty" size={8} fill="currentColor" />}
                <X size={13} />
              </button>
            </Tooltip>
          </div>
        );
      })}
    </nav>
  );
}

export function RemoteEditorWorkspace(props: RemoteEditorWorkspaceProps) {
  const { active, files, activePath, connected, maximized, focusRequest, onMaximize, onOpenFolder, onSave } = props;
  const current = files.find(({ file }) => file.path === activePath)!;
  const ready = current.state === "ready";
  const dirty = current.content !== current.savedContent;
  const [position, setPosition] = useState<EditorPosition>();
  const maximizeLabel = maximized ? tr("还原编辑器") : tr("最大化编辑器");
  const language = languageForFile(activePath, current.content);
  const container = useRef<HTMLElement>(null);
  useEffect(() => {
    // Keep keyboard focus here while the remote read and Monaco's lazy import finish.
    if (active && !container.current?.contains(document.activeElement)) {
      container.current?.focus({ preventScroll: true });
    }
  }, [active, activePath, focusRequest]);

  return (
    <section ref={container} tabIndex={-1} className="remote-editor-workspace" aria-label={tr("远程文件编辑器")}>
      <div className="remote-editor-tabs-bar">
        <EditorTabs {...props} />
        {ready && !current.readOnly && (
          <Tooltip placement="bottom" title={connected ? tr("保存 (Ctrl+S)") : tr("请重连后保存")}>
            <Button type={dirty ? "primary" : "text"} size="small" icon={<Save size={14} />}
              disabled={!connected || current.saving} loading={current.saving} onClick={() => onSave(activePath)}>
              {current.saving ? tr("保存中") : dirty ? tr("保存") : tr("已保存")}
            </Button>
          </Tooltip>
        )}
        <Tooltip placement="bottomRight" title={maximizeLabel}>
          <Button type="text" size="small" icon={maximized ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
            onClick={onMaximize} aria-label={maximizeLabel} />
        </Tooltip>
      </div>
      <div className="remote-editor-body">
        {files.some((entry) => entry.state === "ready") && (
          <div className="remote-editor-monaco" hidden={!ready}>
            <Suspense fallback={<RemoteEditorLoading />}>
              <RemoteFileEditor
                active={active && ready}
                files={files}
                file={ready ? current : undefined}
                language={language}
                focusRequest={focusRequest}
                targetPosition={props.targetPosition}
                onChange={props.onChange}
                onPosition={setPosition}
                onProblemsChange={props.onProblemsChange}
              />
            </Suspense>
          </div>
        )}
        {!ready && (
          <RemoteEditorNotice file={current}
            onContinue={() => props.onContinueLargeFile(activePath)}
            onForceRead={() => props.onForceRead(activePath)} />
        )}
      </div>
      <footer className="remote-editor-status">
        <Tooltip title={activePath + " " + tr("· 打开所在目录")}>
          <button type="button" onClick={() => onOpenFolder(parentRemotePath(activePath))} disabled={!connected}>
            <FolderOpen size={13} /><span>{activePath}</span>
          </button>
        </Tooltip>
        {!connected && <strong>{tr("连接已断开，修改已保留")}</strong>}
        {current.readOnly && <strong>{current.detached ? tr("原路径已失效，请复制草稿后关闭") : tr("只读")}</strong>}
        {ready && position && (
          <>
            <span>{tr("行 {0}，列 {1}", position.lineNumber, position.column)}</span>
            <span className="editor-encoding">{position.bom ? "UTF-8 BOM" : "UTF-8"}</span>
            <span className="editor-encoding">{position.eol}</span>
          </>
        )}
        <span>{ready ? (languageLabels[language] ?? language) : statusLabel(current)}</span>
      </footer>
    </section>
  );
}

const languageLabels: Record<string, string> = {
  nginx: "Nginx", get plaintext() { return tr("纯文本"); }, shellscript: "Shell", typescript: "TypeScript",
  javascript: "JavaScript", json: "JSON", jsonc: "JSONC", yaml: "YAML", docker: "Dockerfile",
  markdown: "Markdown", html: "HTML", css: "CSS", ini: "INI", sql: "SQL", toml: "TOML",
  go: "Go", python: "Python", rust: "Rust", xml: "XML", "ssh-config": "SSH Config",
};

function RemoteEditorLoading() {
  return <PanelLoading label={tr("正在加载编辑器")} layout="editor" />;
}

function RemoteEditorNotice({
  file,
  onContinue,
  onForceRead,
}: {
  file: RemoteEditorFile;
  onContinue: () => void;
  onForceRead: () => void;
}) {
  if (file.state === "loading") {
    return <PanelLoading layout="editor" label={[file.notice && localizeMessage(file.notice), file.detail].filter(Boolean).join(" · ") || tr("正在读取文件")} />;
  }

  return (
    <div className="remote-editor-notice">
      <AlertTriangle size={52} strokeWidth={1.8} />
      <div className="remote-editor-notice-title">{file.notice && localizeMessage(file.notice)}</div>
      {file.detail ? (
        <div className="remote-editor-notice-detail">{file.state === "blocked" ? localizeMessage(file.detail) : file.detail}</div>
      ) : null}
      {file.state === "large-confirm" ? (
        <Button type="primary" onClick={onContinue}>
          {tr("仍然打开")}
        </Button>
      ) : null}
      {file.state === "blocked" && file.canForceRead ? (
        <Button type="primary" onClick={onForceRead}>
          {tr("强制按文本读取")}
        </Button>
      ) : null}
    </div>
  );
}

function statusLabel(file: RemoteEditorFile) {
  if (file.state === "loading") {
    return tr("加载中");
  }
  if (file.state === "large-confirm") {
    return tr("大文件");
  }
  return tr("不可编辑");
}
