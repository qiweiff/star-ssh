import { tr } from "../i18n";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useMonaco } from "@monaco-editor/react";
import type { editor } from "monaco-editor";
import { configureMonaco, prepareMonacoTextmateHighlighting } from "../editor/monacoEnvironment";
import { remoteEditorOptions } from "../editor/options";
import { useWorkbenchTheme } from "../theme/appearance";
import type { RemoteFilePosition } from "../types";
import { PanelLoading } from "./Loading";
import type { EditorPosition, RemoteEditorFile } from "./RemoteEditorWorkspace";

type Props = {
  active: boolean;
  files: RemoteEditorFile[];
  file?: RemoteEditorFile;
  language: string;
  focusRequest: number;
  targetPosition?: RemoteFilePosition;
  onChange: (path: string, value: string) => void;
  onPosition: (position: EditorPosition) => void;
  onProblemsChange: (path: string, count: number) => void;
};

type Document = {
  model: editor.ITextModel;
  view?: editor.ICodeEditorViewState | null;
};

export function RemoteFileEditor(props: Props) {
  const monaco = useMonaco();
  const theme = useWorkbenchTheme();
  const container = useRef<HTMLDivElement>(null);
  const instance = useRef<editor.IStandaloneCodeEditor | null>(null);
  const documents = useRef(new Map<string, Document>());
  const latest = useRef(props);
  latest.current = props;
  const { active, file, files, language, focusRequest } = props;
  const path = file?.file.path;
  const [scope] = useState(() => crypto.randomUUID());
  const [prepared, setPrepared] = useState<string>();
  const lastJump = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!path) return;
    let cancelled = false;
    void prepareMonacoTextmateHighlighting(language)
      .catch((error) => console.error("Failed to initialize TextMate highlighting", error))
      .finally(() => { if (!cancelled) setPrepared(language); });
    return () => { cancelled = true; };
  }, [language, path]);

  // One view per SSH workspace. Each file owns its model, undo stack and view state.
  useLayoutEffect(() => {
    if (!monaco || !container.current) return;
    configureMonaco(monaco);
    const api = monaco.editor;
    const code = api.create(container.current, { ...remoteEditorOptions, model: null });
    instance.current = code;
    const models = documents.current;
    const markers = api.onDidChangeMarkers((resources) => {
      for (const [name, doc] of models) {
        if (resources.some((uri) => uri.toString() === doc.model.uri.toString())) {
          const count = api.getModelMarkers({ resource: doc.model.uri }).length;
          latest.current.onProblemsChange(name, count);
        }
      }
    });
    return () => {
      markers.dispose();
      instance.current = null;
      code.dispose();
      for (const doc of models.values()) doc.model.dispose();
      models.clear();
    };
  }, [monaco]);

  useLayoutEffect(() => {
    if (monaco) monaco.editor.setTheme(theme.editorTheme.name);
  }, [monaco, theme]);

  useLayoutEffect(() => {
    const code = instance.current;
    if (!monaco || !code || !path || prepared !== language) return;
    const current = latest.current.file;
    if (!current) return;
    let doc = documents.current.get(path);
    if (!doc) {
      const uri = monaco.Uri.from({ scheme: "inmemory", authority: "star-ssh", path: "/" + scope + "/" + path });
      const model = monaco.editor.createModel(current.content, language, uri);
      doc = { model };
      documents.current.set(path, doc);
      model.onDidChangeContent(() => latest.current.onChange(path, model.getValue(undefined, true)));
    }
    const { model } = doc;
    if (model.getLanguageId() !== language) monaco.editor.setModelLanguage(model, language);
    code.setModel(model);
    code.updateOptions({
      readOnly: Boolean(current.readOnly),
      domReadOnly: Boolean(current.readOnly),
      readOnlyMessage: { value: current.detached
        ? tr("原路径已失效，请复制草稿后关闭。")
        : tr("此文件已强制按文本读取。为避免损坏原文件，当前为只读模式。") },
    });
    if (doc.view) code.restoreViewState(doc.view);
    const bom = current.content.startsWith("\uFEFF");
    const updatePosition = () => {
      const position = code.getPosition();
      if (position) latest.current.onPosition({
        lineNumber: position.lineNumber, column: position.column,
        eol: model.getEOL() === "\r\n" ? "CRLF" : "LF",
        bom,
      });
    };
    updatePosition();
    const cursor = code.onDidChangeCursorPosition(updatePosition);
    return () => {
      cursor.dispose();
      if (instance.current === code) {
        doc.view = code.saveViewState();
        code.setModel(null);
      }
    };
  }, [monaco, path, language, prepared, scope, file?.readOnly]);

  useEffect(() => {
    const open = new Set(files.map((entry) => entry.file.path));
    for (const [name, doc] of documents.current) {
      if (open.has(name)) continue;
      documents.current.delete(name);
      doc.model.dispose();
    }
  }, [files]);

  useEffect(() => {
    const code = instance.current;
    if (!active || !code || prepared !== language) return;
    const frame = requestAnimationFrame(() => {
      code.layout();
      const target = latest.current.targetPosition;
      if (target && target.path === path && lastJump.current !== focusRequest) {
        lastJump.current = focusRequest;
        const position = code.getModel()?.validatePosition(target);
        if (position) {
          code.setPosition(position);
          code.revealPositionInCenterIfOutsideViewport(position);
        }
      }
      // The user may have moved to the terminal while the file was loading.
      if (container.current?.closest(".remote-editor-workspace")?.contains(document.activeElement)) code.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [active, path, monaco, language, prepared, focusRequest]);

  return (
    <>
      <div className="remote-editor-surface" ref={container} />
      {(!monaco || prepared !== language) && <PanelLoading layout="editor" label={tr("正在加载编辑器")} />}
    </>
  );
}
