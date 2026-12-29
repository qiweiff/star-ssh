import { describe, expect, it } from "vitest";
import { accountPolicy, scopeChange, scopeDraft, type LoginPolicy, type PublicKeyScope } from "./loginPolicy";

const config: LoginPolicy = {
  loginUid: 0, permitRootLogin: "without-password", authenticationMethods: "any",
  password: true, keyboardInteractive: true, publicKey: true, hostBased: false,
  gssapi: false, usePam: true, permitEmptyPasswords: false, refuseConnection: false, startupOverride: false, configOnly: false,
  managed: false, editable: false, publicKeyScope: null,
};

const read = (changes: Partial<LoginPolicy> = {}) => accountPolicy({ ...config, ...changes });

describe("公钥登录范围", () => {
  const scope: PublicKeyScope = { kind: "system", source: "192.0.2.5", revision: "initial", addresses: [] };
  it("默认只按账号启用，打开白名单后才带上当前来源", () => {
    const draft = scopeDraft(scope);
    expect(scopeChange(draft)).toEqual({ mode: "account", revision: scope.revision });
    expect(scopeChange({ ...draft, limited: true })).toEqual({
      mode: "allowlist", revision: scope.revision, addresses: [scope.source],
    });
  });
  it("保留已有范围，空白名单不会退化为不限来源", () => {
    const draft = scopeDraft({ ...scope, kind: "legacy", addresses: ["198.51.100.6"] });
    expect(scopeChange(draft)).toMatchObject({ mode: "allowlist", addresses: ["198.51.100.6"] });
    expect(scopeChange({ ...draft, text: "  , " })).toMatchObject({ mode: "allowlist", addresses: [] });
    expect(scopeChange({ ...draft, text: "192.0.2.0/24，::1\n2001:db8::/32,::1" })).toMatchObject({
      addresses: ["192.0.2.0/24", "::1", "2001:db8::/32"],
    });
  });
});

describe("当前登录账号的 SSH 策略", () => {
  it.each(["without-password", "prohibit-password"])("root 受 %s 限制时不能使用密码或键盘交互", (permitRootLogin) => {
    const result = read({ permitRootLogin });
    expect(result).toMatchObject({
      password: "denied", keyboardInteractive: "denied", publicKey: "allowed", heading: "仅允许密钥登录",
    });
    expect(result.notes.join("")).toContain(permitRootLogin);
  });

  it("按登录 UID 区分普通账号和 root，保留 Match 对普通账号的设置", () => {
    expect(read({ loginUid: 1000, permitRootLogin: "no", keyboardInteractive: false })).toMatchObject({
      password: "allowed", keyboardInteractive: "denied", publicKey: "allowed", heading: "允许密码或密钥登录",
    });
    expect(read({ loginUid: 1000, password: false, keyboardInteractive: false, startupOverride: true }))
      .toMatchObject({ heading: "仅允许密钥登录", notes: [expect.stringContaining("启动参数")] });
    expect(read({ permitRootLogin: "yes" })).toMatchObject({ password: "allowed", keyboardInteractive: "allowed" });
  });

  it("禁止 root 登录和仅允许指定命令时，不宣称密钥能登录终端", () => {
    expect(read({ permitRootLogin: "no" })).toMatchObject({
      password: "denied", keyboardInteractive: "denied", publicKey: "denied", heading: "当前账号禁止 SSH 登录",
    });
    expect(read({ permitRootLogin: "forced-commands-only" })).toMatchObject({
      password: "denied", keyboardInteractive: "denied", publicKey: "forced", heading: "仅允许密钥执行指定命令",
    });
    expect(read({ permitRootLogin: "forced-commands-only", publicKey: false }).publicKey).toBe("denied");
    expect(read({ loginUid: 1000, refuseConnection: true }).publicKey).toBe("denied");
  });

  it("排除含已禁用步骤的整条认证链", () => {
    expect(read({ authenticationMethods: "publickey,password" })).toMatchObject({
      publicKey: "denied", password: "denied", heading: "当前账号无可用的认证方式",
    });
    expect(read({ authenticationMethods: "publickey,password publickey" })).toMatchObject({
      publicKey: "allowed", password: "denied", heading: "仅允许密钥登录",
    });
  });

  it("区分单独认证、不同的认证组合和重复公钥", () => {
    expect(read({ loginUid: 1000, authenticationMethods: "publickey,password publickey,keyboard-interactive:pam" }))
      .toMatchObject({ password: "combined", keyboardInteractive: "combined", publicKey: "combined", heading: "登录需要组合认证" });
    expect(read({ loginUid: 1000, authenticationMethods: "password publickey,keyboard-interactive:pam" }))
      .toMatchObject({ password: "allowed", keyboardInteractive: "combined", publicKey: "combined" });
    const twoKeys = read({ authenticationMethods: "publickey,publickey" });
    expect(twoKeys.publicKey).toBe("combined");
    expect(twoKeys.notes.join("")).toContain("两把不同的密钥");
    expect(read({ authenticationMethods: "keyboard-interactive:bsdauth" }).keyboardInteractive).toBe("denied");
    expect(read({ loginUid: 1000, authenticationMethods: "publickey" }).password).toBe("denied");
    expect(read({ gssapi: true }).heading).not.toBe("仅允许密钥登录");
    expect(read({ gssapi: null }).heading).toBe("仅允许密钥登录");
  });

  it("缺少登录身份、规则或认证开关时保留未知状态", () => {
    expect(read({ loginUid: null }).password).toBe("unknown");
    expect(read({ permitRootLogin: null }).publicKey).toBe("unknown");
    expect(read({ authenticationMethods: null }).password).toBe("unknown");
    expect(read({ publicKey: null }).publicKey).toBe("unknown");
    expect(read({ authenticationMethods: "publickey,other" }).publicKey).toBe("unknown");
    expect(read({ configOnly: true }).notes.join("")).toContain("仅依据配置文件");
  });

  it("UsePAM no 排除依赖 PAM 的认证组合，保留其他可用方式", () => {
    const result = read({
      loginUid: 1000, usePam: false, authenticationMethods: "publickey,keyboard-interactive:pam password",
    });
    expect(result).toMatchObject({
      password: "allowed", publicKey: "denied", keyboardInteractive: "denied", heading: "仅允许密码登录",
    });
    expect(result.notes.join("")).toContain("UsePAM no");
  });
});
