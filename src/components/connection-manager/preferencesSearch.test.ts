import { afterEach, expect, it } from "vitest";
import { selectLanguage } from "../../i18n";
import { preferenceGroups, searchPreferences } from "./preferencesSearch";

function results(query: string) {
  const { searchable } = preferenceGroups(["Docker", "Redis"], false);
  return searchPreferences(searchable, query).flatMap(group => group.items.map(item => item.key));
}

afterEach(() => { selectLanguage("zh-CN"); });

it("finds each setting once, including shared switches, with no empty headings", () => {
  expect(results("")).toEqual([
    "language", "theme", "restoreWorkspaceOnStartup", "menu", "notifyAiAuthentication",
    "autoDownloadUpdates", "notifyAppUpdates", "autoConfirmSyncedHostKeys", "autoConfirmNewAiHostKeys",
    "reduceAiConfirmations", "allowAiSshFallback", "about",
  ]);
  expect(searchPreferences(preferenceGroups([], false).searchable, "does not exist")).toEqual([]);
  expect(results("  指纹    AI ")).toEqual(["autoConfirmSyncedHostKeys", "autoConfirmNewAiHostKeys"]);
  expect(results("mCp  通知")).toEqual(["notifyAiAuthentication"]);
  expect(results("通用")).toHaveLength(7);
});

it("distinguishes the two MCP settings and keeps the gateway guidance consistent", () => {
  const both = ["reduceAiConfirmations", "allowAiSshFallback"];
  const off = preferenceGroups([], false);
  expect(off.mcp[0].items.map(item => item.key)).toEqual(both);
  for (const query of ["AI / MCP", "提示词 授权", "审批"]) expect(results(query)).toEqual(both);
  expect(results("高风险")).toEqual(["reduceAiConfirmations"]);
  expect(results("重复确认")).toEqual(["reduceAiConfirmations"]);
  expect(results("SSH SFTP")).toEqual(["allowAiSshFallback"]);
  expect(off.confirmation.cases[2].description).toContain("明确要求");
  const on = preferenceGroups([], true);
  expect(on.confirmation.cases[2].description).toContain("权限不足");
  expect(on.confirmation.cases[2].description).not.toContain("明确要求");
  for (const query of ["明确要求", "权限不足"]) {
    expect(results(query)).toEqual(["allowAiSshFallback"]);
    expect(searchPreferences(on.searchable, query)[0].items.map(item => item.key)).toEqual(results(query));
  }
  selectLanguage("en");
  expect(results("MCP prompt")).toEqual(both);
  expect(results("SFTP")).toEqual(["allowAiSshFallback"]);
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
