import type { editor } from "monaco-editor";
import { workspaceFont } from "../theme/palettes";

export const remoteEditorOptions: editor.IStandaloneEditorConstructionOptions = {
  automaticLayout: true,
  bracketPairColorization: { enabled: true },
  cursorBlinking: "smooth",
  cursorWidth: 2,
  detectIndentation: true,
  ...workspaceFont,
  fontLigatures: false,
  lineHeight: 22,
  lineNumbersMinChars: 3,
  padding: { top: 10, bottom: 10 },
  formatOnPaste: true,
  minimap: { enabled: false },
  overviewRulerBorder: false,
  scrollbar: { verticalScrollbarSize: 9, horizontalScrollbarSize: 9, useShadows: false },
  stickyScroll: { enabled: false },
  renderLineHighlight: "all",
  scrollBeyondLastLine: false,
  smoothScrolling: true,
  tabSize: 2,
  wordWrap: "off",
};
