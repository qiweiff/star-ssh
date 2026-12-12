import type { editor } from "monaco-editor";
import { monoFont } from "../theme/palettes";

export const remoteEditorOptions: editor.IStandaloneEditorConstructionOptions = {
  automaticLayout: true,
  bracketPairColorization: { enabled: true },
  cursorBlinking: "smooth",
  detectIndentation: true,
  fontFamily: monoFont,
  fontLigatures: false,
  fontSize: 13,
  formatOnPaste: true,
  minimap: { enabled: true },
  renderLineHighlight: "all",
  scrollBeyondLastLine: false,
  smoothScrolling: true,
  tabSize: 2,
  wordWrap: "off",
};
