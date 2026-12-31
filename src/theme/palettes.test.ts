import { describe, expect, it } from "vitest";
import { theme as ant } from "antd";
import tauriConfig from "../../src-tauri/tauri.conf.json";
import { antTheme } from "./antd";
import { defaultTheme, resolveTheme, themes } from "./palettes";

function luminance(hex: string) {
  const channels = [1, 3, 5].map((offset) => {
    const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

function contrast(a: string, b: string) {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

it("starts hidden with the default theme as the native window and WebView fallback", () => {
  expect(tauriConfig.app.windows[0]).toMatchObject({
    visible: false,
    backgroundColor: defaultTheme.colors.bg,
  });
});

it("provides distinct choices and safely restores missing or obsolete selections", () => {
  expect(new Set(themes.map((theme) => theme.id)).size).toBe(themes.length);
  expect(themes.length).toBeGreaterThanOrEqual(6);
  expect(resolveTheme(null)).toBe(defaultTheme);
  expect(resolveTheme("retired-theme")).toBe(defaultTheme);
});

describe.each(themes)("$label", (theme) => {
  it("preserves semantic button colors through Ant Design's theme algorithm", () => {
    const config = antTheme(theme);
    const token = ant.getDesignToken(config);
    expect(token.colorPrimary).toBe(theme.colors.accent);
    expect(token.colorError).toBe(theme.colors.danger);
    expect(token.colorErrorHover).toBe(theme.colors["danger-hover"]);
    expect(token.colorErrorActive).toBe(theme.colors["danger-active"]);
    expect(token.colorTextLightSolid).toBe(theme.colors["on-solid"]);
    expect(config.components?.Button?.dangerShadow).toBe("none");
  });

  it("uses the same surfaces in CSS, xterm and Monaco and supplies the ANSI palette", () => {
    expect(resolveTheme(theme.id)).toBe(theme);
    expect(theme.terminal.background).toBe(theme.colors.panel);
    expect(theme.terminal.foreground).toBe(theme.colors.text);
    expect(theme.editorTheme.colors?.["editor.background"]).toBe(theme.colors.panel);
    expect(theme.editorTheme.colors?.["editor.foreground"]).toBe(theme.colors.text);
    expect(theme.editorTheme.type).toBe(theme.scheme);
    expect(theme.editorTheme.settings.length).toBeGreaterThan(0);
    for (const color of ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const) {
      expect(theme.terminal[color]).toMatch(/^#[\da-f]{6}$/i);
      const bright = `bright${color[0].toUpperCase()}${color.slice(1)}` as keyof typeof theme.terminal;
      expect(theme.terminal[bright]).toMatch(/^#[\da-f]{6}$/i);
    }
  });

  it("keeps file icons visible on normal, hovered and selected rows", () => {
    const c = theme.colors;
    for (const [name, color] of Object.entries(c)) {
      if (!name.startsWith("file-")) continue;
      for (const surface of ["panel", "panel-soft", "panel-raised", "hover", "accent-soft"] as const) {
        expect(contrast(color, c[surface]), `${name} on ${surface}`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("keeps text and semantic button states readable", () => {
    const c = theme.colors;
    for (const surface of ["panel", "panel-soft", "panel-raised"] as const) {
      for (const ink of ["text", "text-muted", "text-dim", "accent", "danger", "warning", "success"] as const) {
        expect(contrast(c[ink], c[surface]), `${ink} on ${surface}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    for (const state of ["accent", "accent-hover", "accent-active", "danger", "danger-hover", "danger-active", "warning", "warning-hover", "warning-active"] as const) {
      expect(contrast(c["on-solid"], c[state]), state).toBeGreaterThanOrEqual(4.5);
    }
  });
});
