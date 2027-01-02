import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { aiConnectionLabel, connectionGroupLabel, connectionGroupOptions } from "../utils/connections";
import { appErrorMessage } from "../utils/errors";
import { getLocale, localizeMessage, parseLanguage, resolveLanguage, selectLanguage, tr, trNode } from "./index";

afterEach(() => {
  vi.unstubAllGlobals();
  selectLanguage("system");
});

describe("desktop language", () => {
  it("uses supported system languages in order and validates stored values", () => {
    expect(resolveLanguage("system", ["fr-FR", "ru_RU", "ja-JP"])).toBe("ru");
    expect(resolveLanguage("system", ["ja-JP"])).toBe("ja");
    expect(resolveLanguage("system", ["zh-Hant"])).toBe("zh-CN");
    expect(resolveLanguage("system", ["it"])).toBe("en");
    expect(resolveLanguage("system", [])).toBe("zh-CN");
    expect(resolveLanguage("en", ["zh-CN"])).toBe("en");
    for (const value of ["constructor", "__proto__", "uz", null, {}, 1]) {
      expect(parseLanguage(value)).toBe("system");
    }
    expect(parseLanguage("ja")).toBe("ja");
  });

  it("applies changes immediately even if local storage fails", () => {
    const setItem = vi.fn();
    vi.stubGlobal("localStorage", { setItem });
    vi.stubGlobal("window", { navigator: { languages: ["ru-RU"] } });
    expect(selectLanguage("en")).toBe(true);
    expect(setItem).toHaveBeenCalledWith("star-ssh:v1:language", '"en"');
    expect(tr("偏好设置")).toBe("Preferences");
    setItem.mockImplementation(() => { throw new Error("storage unavailable"); });
    expect(selectLanguage("system")).toBe(false);
    expect(getLocale()).toBe("ru");
    expect(tr("偏好设置")).toBe("Настройки");
  });

  it("interpolates only the template and leaves unknown messages and user data alone", () => {
    selectLanguage("en");
    expect(tr("{0}：{1}", "{1} $&", "原始名称")).toBe("{1} $&: 原始名称");
    for (const value of ["__proto__", "constructor", "command: 删除", "新消息 {0}"]) {
      expect(localizeMessage(value)).toBe(value);
    }
    expect(localizeMessage("GitHub 返回 HTTP 403")).toContain("403");
    const rich = trNode("{0}：{1}", createElement("strong", null, "<user>"), "{0}");
    expect(renderToStaticMarkup(createElement("span", null, rich))).toBe("<span><strong>&lt;user&gt;</strong>: {0}</span>");
  });

  it("keeps group identities separate from display names across languages", () => {
    selectLanguage("en");
    expect(connectionGroupLabel("")).toBe("Default group");
    expect(connectionGroupLabel("Default group")).toBe("Default group (custom)");
    expect(connectionGroupLabel("默认分组")).toBe("默认分组");
    expect(aiConnectionLabel({ group: "", label: "默认分组" })).toBe("Default group");
    expect(aiConnectionLabel({ group: "", label: "服务器" })).toBe("服务器");
    expect(aiConnectionLabel({ label: "默认分组" })).toBe("默认分组");
    selectLanguage("ja");
    expect(connectionGroupLabel("")).toBe("デフォルトグループ");
    expect(connectionGroupLabel("Default group")).toBe("Default group");
    expect(connectionGroupOptions(["Default group"], [""], "").map(item => item.value)).toEqual(["", "Default group"]);
  });

  it("does not pick a different group when translated aliases overlap real names", () => {
    selectLanguage("en");
    const names = ["Default group", "Default group (custom)", "Default group (custom) (custom)"];
    const options = connectionGroupOptions(names, [""], "");
    expect(new Set(options.map(option => option.label)).size).toBe(4);
    expect(connectionGroupOptions(names, [""], "Default group")).toEqual([options[0]]);
    expect(connectionGroupOptions(names, [""], names[1])[0].value).toBe(names[1]);
    expect(connectionGroupOptions(names, [""], names[2])[0].value).toBe(names[2]);
  });

  it("classifies SSH errors before localizing native operation errors", () => {
    selectLanguage("en");
    expect(appErrorMessage("数据库操作超时，请刷新并核对数据")).toBe("Database action timed out. Refresh and verify the data.");
    expect(appErrorMessage("connection timed out")).toContain(tr("连接超时"));
  });
});
