import {
  createHighlighterCore,
  type HighlighterCore,
  type LanguageInput,
  type ThemeRegistrationResolved,
} from "@shikijs/core";
import { createOnigurumaEngine } from "@shikijs/engine-oniguruma";
import { shikiToMonaco, textmateThemeToMonacoTheme } from "@shikijs/monaco";
import type { editor } from "monaco-editor";
import type { MonacoNamespace } from "./monacoEnvironment";
import { themes } from "../theme/palettes";
import { getWorkbenchTheme } from "../theme/appearance";

const languageLoaders: Record<string, LanguageInput> = {
  apache: () => import("@shikijs/langs/apache"),
  c: () => import("@shikijs/langs/c"),
  cpp: () => import("@shikijs/langs/cpp"),
  css: () => import("@shikijs/langs/css"),
  docker: () => import("@shikijs/langs/docker"),
  dotenv: () => import("@shikijs/langs/dotenv"),
  fish: () => import("@shikijs/langs/fish"),
  go: () => import("@shikijs/langs/go"),
  html: () => import("@shikijs/langs/html"),
  ini: () => import("@shikijs/langs/ini"),
  java: () => import("@shikijs/langs/java"),
  javascript: () => import("@shikijs/langs/javascript"),
  json: () => import("@shikijs/langs/json"),
  jsonc: () => import("@shikijs/langs/jsonc"),
  jsx: () => import("@shikijs/langs/jsx"),
  less: () => import("@shikijs/langs/less"),
  log: () => import("@shikijs/langs/log"),
  lua: () => import("@shikijs/langs/lua"),
  make: () => import("@shikijs/langs/make"),
  markdown: () => import("@shikijs/langs/markdown"),
  nginx: () => import("@shikijs/langs/nginx"),
  perl: () => import("@shikijs/langs/perl"),
  php: () => import("@shikijs/langs/php"),
  powershell: () => import("@shikijs/langs/powershell"),
  python: () => import("@shikijs/langs/python"),
  ruby: () => import("@shikijs/langs/ruby"),
  rust: () => import("@shikijs/langs/rust"),
  scss: () => import("@shikijs/langs/scss"),
  shellscript: () => import("@shikijs/langs/shellscript"),
  sql: () => import("@shikijs/langs/sql"),
  "ssh-config": () => import("@shikijs/langs/ssh-config"),
  systemd: () => import("@shikijs/langs/systemd"),
  toml: () => import("@shikijs/langs/toml"),
  tsx: () => import("@shikijs/langs/tsx"),
  typescript: () => import("@shikijs/langs/typescript"),
  xml: () => import("@shikijs/langs/xml"),
  yaml: () => import("@shikijs/langs/yaml"),
};

const editorThemes: ThemeRegistrationResolved[] = themes.map((theme) => theme.editorTheme);

let themeDefined = false;
let highlighterPromise: Promise<HighlighterCore> | null = null;
let highlightingQueue = Promise.resolve();
const highlightedLanguages = new Set<string>();
const languagePromises = new Map<string, Promise<void>>();

export function defineRemoteEditorTheme(monacoInstance: MonacoNamespace) {
  if (themeDefined) {
    return;
  }
  themeDefined = true;
  for (const theme of editorThemes) {
    monacoInstance.editor.defineTheme(theme.name, textmateThemeToMonacoTheme(theme) as editor.IStandaloneThemeData);
  }
}

export function supportsTextmateHighlighting(language: string) {
  return language in languageLoaders;
}

export function isTextmateHighlightingReady(language: string) {
  return highlightedLanguages.has(language);
}

export function prepareTextmateHighlighting(
  monacoInstance: MonacoNamespace,
  language: string,
) {
  defineRemoteEditorTheme(monacoInstance);
  if (
    !supportsTextmateHighlighting(language) ||
    isTextmateHighlightingReady(language)
  ) {
    return Promise.resolve();
  }
  const existingPromise = languagePromises.get(language);
  if (existingPromise) {
    return existingPromise;
  }

  const languagePromise = highlightingQueue
    .catch(() => undefined)
    .then(() => initializeTextmateLanguage(monacoInstance, language))
    .finally(() => {
      languagePromises.delete(language);
    });
  languagePromises.set(language, languagePromise);
  highlightingQueue = languagePromise;
  return languagePromise;
}

async function initializeTextmateLanguage(
  monacoInstance: MonacoNamespace,
  language: string,
) {
  if (isTextmateHighlightingReady(language)) {
    return;
  }
  const highlighter = await getHighlighter();
  await highlighter.loadLanguage(languageLoaders[language]);
  registerMissingLanguage(monacoInstance, language);
  shikiToMonaco(highlighter, monacoInstance, {
    tokenizeMaxLineLength: 20_000,
    tokenizeTimeLimit: 100,
  });
  // The bridge selects the first loaded theme whenever a grammar is registered.
  // A user may have switched palettes while loadLanguage was pending.
  monacoInstance.editor.setTheme(getWorkbenchTheme().editorTheme.name);
  highlightedLanguages.add(language);
}

function getHighlighter() {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighterCore({
      themes: editorThemes,
      langs: [],
      engine: createOnigurumaEngine(
        import("@shikijs/engine-oniguruma/wasm-inlined").then(
          (module) => module.default,
        ),
      ),
    }).catch((error) => {
      highlighterPromise = null;
      throw error;
    });
  }
  return highlighterPromise;
}

function registerMissingLanguage(
  monacoInstance: MonacoNamespace,
  language: string,
) {
  const registered = monacoInstance.languages
    .getLanguages()
    .some((item) => item.id === language);
  if (!registered) {
    monacoInstance.languages.register({ id: language });
  }
}
