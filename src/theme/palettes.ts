import { tr } from "../i18n";
import type { CSSProperties } from "react";
import type { ThemeRegistration, ThemeRegistrationResolved } from "@shikijs/core";
import type { ITheme } from "@xterm/xterm";
import graphiteSyntax from "@shikijs/themes/github-dark-default";
import duskSyntax from "@shikijs/themes/one-dark-pro";
import oceanSyntax from "@shikijs/themes/nord";
import irisSyntax from "@shikijs/themes/rose-pine-moon";
import paperSyntax from "@shikijs/themes/github-light-default";
import sandSyntax from "@shikijs/themes/solarized-light";
import celadonSyntax from "@shikijs/themes/everforest-light";

type Palette = {
  chrome: string;
  sidebar: string;
  surface: string;
  text: string;
  accent: string;
  success: string;
  warning: string;
  danger: string;
};

export const uiFont = '"Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif';
export const monoFont = '"Cascadia Mono", "SFMono-Regular", Consolas, "Microsoft YaHei Mono", "Noto Sans Mono CJK SC", "Microsoft YaHei", monospace';
export const workspaceFont = { fontFamily: monoFont, fontSize: 14 };
export const controlRadius = 4;
// Machine-readable artwork keeps a fixed contrast on every surface.
export const qrCodeColors = { color: "#000000", bgColor: "#ffffff" };

function mix(base: string, tint: string, amount: number) {
  const channels = [1, 3, 5].map((offset) => {
    const a = parseInt(base.slice(offset, offset + 2), 16);
    const b = parseInt(tint.slice(offset, offset + 2), 16);
    return Math.round(a + (b - a) * amount).toString(16).padStart(2, "0");
  });
  return "#" + channels.join("");
}

const ansiColors = [
  "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
  "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite",
] as const;

function defineTheme(id: string, label: () => string, syntax: ThemeRegistration, p: Palette) {
  const scheme = syntax.type === "light" ? "light" : "dark";
  const dark = scheme === "dark";
  const solidInk = dark ? p.chrome : "#ffffff";
  const stronger = dark ? "#ffffff" : "#000000";
  const colors = {
    bg: p.chrome,
    panel: p.surface,
    "panel-soft": p.sidebar,
    "panel-raised": mix(p.surface, "#ffffff", dark ? 0.06 : 0.7),
    border: mix(p.surface, p.text, 0.30),
    "border-soft": mix(p.surface, p.text, 0.15),
    text: p.text,
    "text-muted": mix(p.surface, p.text, dark ? 0.78 : 0.85),
    "text-dim": mix(p.surface, p.text, dark ? 0.69 : 0.77),
    "file-text": dark ? "#b3bfce" : "#51647a",
    "file-folder": dark ? "#e5bd7e" : "#9e6e1a",
    "file-config": dark ? "#93bafa" : "#3264a8",
    "file-docker": dark ? "#7bc8e5" : "#167592",
    "file-script": dark ? "#86d5ae" : "#207352",
    "file-nginx": dark ? "#7ed5a3" : "#1b7955",
    "file-doc": dark ? "#beaaf2" : "#7354ae",
    "file-archive": dark ? "#eda66e" : "#a44f1b",
    hover: mix(p.sidebar, p.text, 0.08),
    accent: p.accent,
    "accent-hover": mix(p.accent, stronger, 0.10),
    "accent-active": mix(p.accent, stronger, 0.19),
    "accent-soft": mix(p.surface, p.accent, dark ? 0.18 : 0.12),
    "accent-border": mix(p.surface, p.accent, 0.52),
    "accent-overlay": p.accent + "30",
    danger: p.danger,
    "danger-hover": mix(p.danger, stronger, 0.10),
    "danger-active": mix(p.danger, stronger, 0.19),
    "danger-soft": mix(p.surface, p.danger, 0.12),
    "danger-border": mix(p.surface, p.danger, 0.48),
    success: p.success,
    "success-soft": mix(p.surface, p.success, 0.12),
    warning: p.warning,
    "warning-hover": mix(p.warning, stronger, 0.10),
    "warning-active": mix(p.warning, stronger, 0.19),
    "warning-soft": mix(p.surface, p.warning, 0.12),
    "warning-border": mix(p.surface, p.warning, 0.48),
    "on-solid": solidInk,
    scrollbar: mix(p.sidebar, p.text, 0.32),
    mask: dark ? "#080a1080" : "#151c2b45",
    shadow: dark ? "0 6px 20px #00000045" : "0 6px 20px #10162221",
  };
  const variables = Object.fromEntries(Object.entries(colors).map(([role, value]) => [`--app-${role}`, value]));
  const css = {
    ...variables,
    "--app-font": uiFont,
    "--app-mono": monoFont,
    "--app-radius": `${controlRadius}px`,
    colorScheme: scheme,
  } satisfies CSSProperties & Record<string, string>;

  const terminal: ITheme = {
    background: p.surface,
    foreground: p.text,
    cursor: p.text,
    cursorAccent: p.surface,
    selectionBackground: colors["accent-border"],
    selectionForeground: p.text,
    scrollbarSliderBackground: colors.scrollbar,
    scrollbarSliderHoverBackground: colors["text-dim"],
    scrollbarSliderActiveBackground: colors["text-muted"],
  };
  for (const key of ansiColors) {
    const suffix = key[0].toUpperCase() + key.slice(1);
    terminal[key] = syntax.colors?.[`terminal.ansi${suffix}`];
  }
  const editorTheme: ThemeRegistrationResolved = {
    ...syntax,
    name: `starssh-${id}`,
    type: scheme,
    fg: p.text,
    bg: p.surface,
    settings: syntax.settings ?? syntax.tokenColors ?? [],
    colors: {
      ...syntax.colors,
      foreground: p.text,
      focusBorder: p.accent,
      "editor.background": p.surface,
      "editor.foreground": p.text,
      "editorCursor.foreground": p.accent,
      "editor.selectionBackground": p.accent + "48",
      "editor.lineHighlightBackground": mix(p.surface, p.text, 0.045),
      "editor.lineHighlightBorder": p.surface + "00",
      "editorIndentGuide.background1": mix(p.surface, p.text, 0.11),
      "editorIndentGuide.activeBackground1": mix(p.surface, p.accent, 0.5),
      "editorLineNumber.foreground": mix(p.surface, p.text, dark ? 0.55 : 0.67),
      "editorLineNumber.activeForeground": p.text,
      "editorWidget.background": colors["panel-raised"],
      "editorWidget.border": colors.border,
      "editorError.foreground": p.danger,
      "editorWarning.foreground": p.warning,
    },
  };
  return { id, get label() { return label(); }, scheme, colors, css, terminal, editorTheme };
}

export const themes = [
  defineTheme("graphite", () => tr("石墨"), graphiteSyntax, {
    chrome: "#191c20", sidebar: "#23272d", surface: "#1d2025", text: "#e6e9ed",
    accent: "#83b8ff", success: "#84cf9b", warning: "#e9bf78", danger: "#ff9794",
  }),
  defineTheme("dusk", () => tr("暮蓝"), {
    ...duskSyntax,
    tokenColors: [
      ...duskSyntax.tokenColors ?? [],
      { scope: ["keyword", "storage"], settings: { foreground: "#e8a574" } },
      { scope: ["keyword.directive.nginx", "entity.name.function"], settings: { foreground: "#85bfee" } },
      { scope: ["constant.numeric", "constant.language"], settings: { foreground: "#c4a1df" } },
      { scope: "string", settings: { foreground: "#91cbaa" } },
      { scope: "comment", settings: { foreground: "#919aaa", fontStyle: "italic" } },
    ],
  }, {
    chrome: "#151820", sidebar: "#20252f", surface: "#1a1e27", text: "#d7dce5",
    accent: "#88b9f5", success: "#8ad5ad", warning: "#efc181", danger: "#ff9a94",
  }),
  defineTheme("ocean", () => tr("深海"), oceanSyntax, {
    chrome: "#10232d", sidebar: "#1c333e", surface: "#152b36", text: "#def0f2",
    accent: "#70d5d2", success: "#98d7a2", warning: "#ecd28b", danger: "#ffaaa1",
  }),
  defineTheme("iris", () => tr("鸢尾"), irisSyntax, {
    chrome: "#201c2c", sidebar: "#2e283b", surface: "#252131", text: "#eae4f5",
    accent: "#c1a5ff", success: "#9bd6af", warning: "#edc892", danger: "#f599ad",
  }),
  defineTheme("paper", () => tr("纸白"), paperSyntax, {
    chrome: "#e9edf2", sidebar: "#f2f4f7", surface: "#ffffff", text: "#202a36",
    accent: "#2559a5", success: "#23683e", warning: "#865711", danger: "#aa343e",
  }),
  defineTheme("sand", () => tr("暖砂"), sandSyntax, {
    chrome: "#eae0cd", sidebar: "#f3eada", surface: "#fcf7ec", text: "#3d352d",
    accent: "#8d4b24", success: "#44653b", warning: "#805611", danger: "#a3343c",
  }),
  defineTheme("celadon", () => tr("青瓷"), celadonSyntax, {
    chrome: "#dce8e0", sidebar: "#eaf1ec", surface: "#f7faf6", text: "#223a32",
    accent: "#256649", success: "#366629", warning: "#815524", danger: "#a33e48",
  }),
];

export type WorkbenchTheme = (typeof themes)[number];
export const defaultTheme = themes[0];
export function resolveTheme(id: unknown) {
  return themes.find((theme) => theme.id === id) ?? defaultTheme;
}
