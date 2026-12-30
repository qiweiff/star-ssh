import { useEffect, useRef, useState } from "react";
import Editor, { type OnMount } from "@monaco-editor/react";
import { PanelLoading } from "./Loading";
import { languageForFile } from "../editor/languages";
import {
  configureMonaco,
  prepareMonacoTextmateHighlighting,
} from "../editor/monacoEnvironment";
import { remoteEditorOptions } from "../editor/options";
import {
  isTextmateHighlightingReady,
  supportsTextmateHighlighting,
} from "../editor/syntaxHighlighting";
import type { RemoteFileEntry } from "../types";
import { useWorkbenchTheme } from "../theme/appearance";

type RemoteFileEditorProps = {
  file: RemoteFileEntry;
  content: string;
  readOnly?: boolean;
  onChange: (value: string) => void;
  onSave: () => void;
  onProblemsChange?: (count: number) => void;
};

export function RemoteFileEditor({
  file,
  content,
  readOnly = false,
  onChange,
  onSave,
  onProblemsChange,
}: RemoteFileEditorProps) {
  const language = languageForFile(file.path, content);
  const theme = useWorkbenchTheme();
  const [highlightingReady, setHighlightingReady] = useState(
    () =>
      !supportsTextmateHighlighting(language) ||
      isTextmateHighlightingReady(language),
  );
  const [modelPath] = useState(() => {
    const path = file.path.split("/").filter(Boolean).map(encodeURIComponent).join("/");
    return `inmemory://star-ssh/${Math.random().toString(36).slice(2)}/${path}`;
  });
  const onSaveRef = useRef(onSave);
  const onChangeRef = useRef(onChange);
  onSaveRef.current = onSave;
  onChangeRef.current = onChange;

  useEffect(() => {
    if (
      !supportsTextmateHighlighting(language) ||
      isTextmateHighlightingReady(language)
    ) {
      setHighlightingReady(true);
      return;
    }

    let disposed = false;
    setHighlightingReady(false);
    void prepareMonacoTextmateHighlighting(language)
      .catch((error) => {
        console.error("Failed to initialize TextMate highlighting", error);
      })
      .finally(() => {
        if (!disposed) {
          setHighlightingReady(true);
        }
      });

    return () => {
      disposed = true;
    };
  }, [language]);

  const handleMount: OnMount = (editor, monacoInstance) => {
    configureMonaco(monacoInstance);
    const model = editor.getModel();
    if (model) {
      monacoInstance.editor.setModelLanguage(model, language);
    }

    if (!readOnly) {
      editor.addCommand(
        monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyCode.KeyS,
        () => {
          onChangeRef.current(editor.getValue());
          onSaveRef.current();
        },
      );
    }
    editor.focus();

    const wrapper =
      editor.getContainerDomNode().closest(".remote-editor-monaco") ??
      editor.getContainerDomNode().parentElement;
    if (wrapper) {
      const observer = new ResizeObserver(() => {
        editor.layout();
      });
      observer.observe(wrapper);
      editor.onDidDispose(() => observer.disconnect());
    }
    requestAnimationFrame(() => {
      editor.layout();
    });
  };

  if (!highlightingReady) {
    return <PanelLoading layout="editor" label="正在加载语法高亮" />;
  }

  return (
    <div className="remote-editor-monaco">
      <Editor
        loading={<PanelLoading layout="editor" label="正在加载编辑器" />}
        path={modelPath}
        height="100%"
        width="100%"
        value={content}
        language={language}
        theme={theme.editorTheme.name}
        beforeMount={configureMonaco}
        onChange={(value) => onChangeRef.current(value ?? "")}
        onMount={handleMount}
        onValidate={(markers) => onProblemsChange?.(markers.length)}
        options={
          readOnly
            ? {
                ...remoteEditorOptions,
                readOnly: true,
                domReadOnly: true,
                readOnlyMessage: {
                  value: "文件通过强制文本读取打开，为避免损坏原文件，当前为只读模式。",
                },
              }
            : remoteEditorOptions
        }
      />
    </div>
  );
}
