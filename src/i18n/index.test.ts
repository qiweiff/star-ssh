import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { aiConnectionLabel, connectionGroupLabel, connectionGroupOptions } from "../utils/connections";
import { appErrorMessage } from "../utils/errors";
import { getLocale, localizeMessage, onLocaleChange, parseLanguage, resolveLanguage, selectLanguage, tr, trNode } from "./index";
import patterns from "./nativePatterns.json";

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

  it("clears transient notices only when the displayed locale changes", () => {
    const browser = Object.assign(new EventTarget(), { navigator: { languages: ["en"] } });
    vi.stubGlobal("window", browser);
    selectLanguage("en");
    const clear = vi.fn();
    const unsubscribe = onLocaleChange(clear);
    selectLanguage("system");
    expect(clear).not.toHaveBeenCalled();
    browser.navigator.languages = ["ja"];
    browser.dispatchEvent(new Event("languagechange"));
    selectLanguage("ru");
    unsubscribe();
    selectLanguage("zh-CN");
    expect(clear).toHaveBeenCalledTimes(2);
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

  it.each(["en", "ru", "ja"] as const)("renders each native message format in %s", locale => {
    selectLanguage(locale);
    const samples: Record<string, string> = {
      text: "删除 {1} $&", number: "123", package: "docker-ce", privateField: "certPath",
      message: "用户名已存在", github: "GitHub 返回 HTTP 403", httpStatus: "502 Bad Gateway", acmeHint: "，或改选 ZeroSSL",
      preflight: "本机验证预检", fileKind: "私钥", nginxChannel: "稳定版",
    };
    for (const [key, fields] of Object.entries(patterns)) {
      const values = fields.map(field => samples[field]);
      expect(values, key).not.toContain(undefined);
      const source = key.replace(/\{(\d+)\}/g, (_, i) => values[Number(i)]);
      const expected = tr(key, ...values.map(value => value === samples.github ? tr("GitHub 返回 HTTP {0}", "403") : tr(value)));
      expect(localizeMessage(source), key).toBe(expected);
    }
  });

  it("translates nested native errors without interpreting paths, logs or unknown parameters", () => {
    const error = "用户名已存在。已恢复原目录设置，目标副本已保留。";
    selectLanguage("zh-CN");
    expect(localizeMessage(error)).toBe(error);
    selectLanguage("en");
    expect(localizeMessage(error)).toContain("Username already exists");
    expect(localizeMessage("删除 不是普通文件")).toBe(tr("{0} 不是普通文件", "删除"));
    expect(localizeMessage("删除 · 等待节点确认")).toBe("删除 · Awaiting node confirmation");
    for (const channel of ["稳定版", "主线版"]) {
      expect(localizeMessage(`${channel}暂不可用。GitHub 返回 HTTP 403`))
        .toBe(tr("{0}暂不可用。{1}", tr(channel), tr("GitHub 返回 HTTP {0}", "403")));
    }
    expect(localizeMessage("自定义暂不可用。raw")).toBe("自定义暂不可用。raw");
    for (const status of ["502", "502 Bad Gateway", "200 OK"]) {
      expect(localizeMessage(`同步服务器未返回 v3 响应（HTTP ${status}）`))
        .toBe(tr("同步服务器未返回 v3 响应（HTTP {0}）", status));
    }
    expect(localizeMessage("ACME 申请次数已达到限制，请稍后再试")).toBe(tr("ACME 申请次数已达到限制，请稍后再试{0}", ""));
    for (const raw of ["GitHub 返回 HTTP invalid", "下载 用户文件", "请填写 custom", "保存端口转发规则失败：日志\n原始内容"]) {
      expect(localizeMessage(raw)).toBe(raw);
    }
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
