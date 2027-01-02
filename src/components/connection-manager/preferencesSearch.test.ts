import { afterEach, expect, it } from "vitest";
import { selectLanguage } from "../../i18n";
import { preferenceGroups, searchPreferences } from "./preferencesSearch";

function results(query: string) {
  const { searchable } = preferenceGroups(["Docker", "Redis"]);
  return searchPreferences(searchable, query).flatMap(group => group.items.map(item => item.key));
}

afterEach(() => { selectLanguage("zh-CN"); });

it("finds each setting once, including shared switches, with no empty headings", () => {
  expect(results("")).toEqual([
    "language", "theme", "restoreWorkspaceOnStartup", "menu", "notifyAiAuthentication",
    "autoDownloadUpdates", "notifyAppUpdates", "autoConfirmSyncedHostKeys", "autoConfirmNewAiHostKeys",
    "reduceAiConfirmations", "about",
  ]);
  expect(searchPreferences(preferenceGroups([]).searchable, "does not exist")).toEqual([]);
  expect(results("  指纹    AI ")).toEqual(["autoConfirmSyncedHostKeys", "autoConfirmNewAiHostKeys"]);
  expect(results("mCp  通知")).toEqual(["notifyAiAuthentication"]);
  expect(results("通用")).toHaveLength(7);
});

it("finds the single MCP confirmation switch by its scope and translated guidance", () => {
  expect(preferenceGroups([]).mcp[0].items.map(item => item.key)).toEqual(["reduceAiConfirmations"]);
  for (const query of ["AI / MCP", "提示词 授权", "高风险", "SSH SFTP", "重复确认", "审批"]) {
    expect(results(query)).toEqual(["reduceAiConfirmations"]);
  }
  selectLanguage("en");
  expect(results("MCP prompt")).toEqual(["reduceAiConfirmations"]);
  expect(results("提示词")).toEqual([]);
});

it("matches descriptions, theme and menu options, and follows language changes", () => {
  expect(results("编辑器")).toEqual(["theme"]);
  expect(results("深海")).toEqual(["theme"]);
  expect(results("redis")).toEqual(["menu"]);
  expect(results("日本語")).toEqual(["language"]);
  selectLanguage("en");
  expect(results("FINGERPRINT")).toEqual(["autoConfirmSyncedHostKeys", "autoConfirmNewAiHostKeys"]);
  expect(results("指纹")).toEqual([]);
  selectLanguage("ru");
  expect(results("ЯЗЫК")).toEqual(["language"]);
  selectLanguage("ja");
  expect(results("メニュー")).toEqual(["menu"]);
});
