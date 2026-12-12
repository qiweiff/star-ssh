import { loader } from "@monaco-editor/react";
import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import JsonWorker from "monaco-editor/languages/features/json/json.worker?worker";
import CssWorker from "monaco-editor/languages/features/css/css.worker?worker";
import HtmlWorker from "monaco-editor/languages/features/html/html.worker?worker";
import TypeScriptWorker from "monaco-editor/languages/features/typescript/ts.worker?worker";
import { createTokenizationSupport } from "monaco-editor/languages/features/json/tokenization.js";
import {
  defineRemoteEditorTheme,
  prepareTextmateHighlighting,
} from "./syntaxHighlighting";

type MonacoEnvironment = {
  getWorker: (_workerId: string, label: string) => Worker;
};

(globalThis as typeof globalThis & { MonacoEnvironment?: MonacoEnvironment }).MonacoEnvironment = {
  getWorker: (_workerId, label) => {
    switch (label) {
      case "json": return new JsonWorker();
      case "css": case "scss": case "less": return new CssWorker();
      case "html": case "handlebars": case "razor": return new HtmlWorker();
      case "typescript": case "javascript": return new TypeScriptWorker();
      default: return new EditorWorker();
    }
  },
};

loader.config({ monaco });

export type MonacoNamespace = typeof monaco;
let configured = false;

export function configureMonaco(monacoInstance: MonacoNamespace) {
  if (configured) return;
  defineRemoteEditorTheme(monacoInstance);
  configureJsoncLanguage(monacoInstance);
  const { jsonDefaults } = monacoInstance.json;
  jsonDefaults.setDiagnosticsOptions({ ...jsonDefaults.diagnosticsOptions, allowComments: false });
  configured = true;
}

export function prepareMonacoTextmateHighlighting(language: string) {
  configureMonaco(monaco);
  return prepareTextmateHighlighting(monaco, language);
}

function configureJsoncLanguage(monacoInstance: MonacoNamespace) {
  monacoInstance.languages.register({
    id: "jsonc",
    extensions: [".jsonc"],
    aliases: ["JSONC", "jsonc"],
    mimetypes: ["application/jsonc"],
  });
  monacoInstance.languages.setLanguageConfiguration("jsonc", {
    comments: {
      lineComment: "//",
      blockComment: ["/*", "*/"],
    },
    brackets: [
      ["{", "}"],
      ["[", "]"],
    ],
    autoClosingPairs: [
      { open: "{", close: "}", notIn: ["string"] },
      { open: "[", close: "]", notIn: ["string"] },
      { open: '"', close: '"', notIn: ["string"] },
    ],
  });
  monacoInstance.languages.setTokensProvider("jsonc", createTokenizationSupport(true));
}
