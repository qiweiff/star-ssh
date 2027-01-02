import { tr } from "../../i18n";
export type PublicKeyScope = {
  kind: "system" | "account" | "legacy" | "restricted" | "allowlist";
  source: string;
  revision: string;
  addresses: string[];
};

export type PublicKeyChange =
  | { mode: "account"; revision: string }
  | { mode: "allowlist"; revision: string; addresses: string[] };

export function scopeDraft(scope: PublicKeyScope) {
  return {
    revision: scope.revision,
    limited: scope.addresses.length > 0,
    text: scope.addresses.length ? scope.addresses.join("\n") : scope.source,
  };
}

export function scopeChange(draft: ReturnType<typeof scopeDraft>): PublicKeyChange {
  const { revision, limited, text } = draft;
  if (!limited) return { mode: "account", revision };
  const addresses = [...new Set(text.split(/[\s,，]+/).filter(Boolean))];
  return { mode: "allowlist", revision, addresses };
}

// Raw sshd settings for this connection. A configured method can still be
// excluded by the account's root policy or required as one step of a sequence.
export type LoginPolicy = {
  loginUid: number | null;
  permitRootLogin: string | null;
  authenticationMethods: string | null;
  password: boolean | null;
  keyboardInteractive: boolean | null;
  publicKey: boolean | null;
  publicKeyScope: PublicKeyScope | null;
  hostBased: boolean | null;
  gssapi: boolean | null;
  usePam: boolean | null;
  permitEmptyPasswords: boolean | null;
  refuseConnection: boolean;
  startupOverride: boolean;
  configOnly: boolean;
  editable: boolean;
  managed: boolean;
};

export type PolicyStatus = "allowed" | "denied" | "combined" | "forced" | "unknown";

type AccountPolicy = {
  heading: string;
  password: PolicyStatus;
  keyboardInteractive: PolicyStatus;
  publicKey: PolicyStatus;
  notes: string[];
};

const names: Record<string, string> = {
  get password() { return tr("密码"); },
  get publickey() { return tr("密钥"); },
  get "keyboard-interactive"() { return tr("键盘交互"); },
  get "keyboard-interactive:pam"() { return tr("键盘交互（PAM）"); },
  get hostbased() { return tr("主机认证"); },
  "gssapi-with-mic": "GSSAPI",
  get none() { return tr("空密码"); },
};

export function accountPolicy(raw: LoginPolicy): AccountPolicy {
  const notes: string[] = [];
  const uniform = (heading: string, status: PolicyStatus): AccountPolicy => ({
    heading, password: status, keyboardInteractive: status, publicKey: status, notes,
  });
  if (raw.startupOverride) notes.push(tr("已计入当前 sshd 启动参数中的认证设置。"));
  if (raw.configOnly) notes.push(tr("未能读取 sshd 启动参数，结果仅依据配置文件。"));
  if (raw.refuseConnection) {
    notes.push(tr("当前连接匹配了 RefuseConnection yes。"));
    return uniform(tr("当前连接禁止登录"), "denied");
  }

  const root = raw.loginUid === 0 ? raw.permitRootLogin : "yes";
  if (root === "no") {
    notes.push(tr("PermitRootLogin no 禁止 root 登录。"));
    return uniform(tr("当前账号禁止 SSH 登录"), "denied");
  }
  const forced = root === "forced-commands-only";
  const noPassword = root === "prohibit-password" || root === "without-password";
  if (raw.loginUid == null || (!forced && !noPassword && root !== "yes") || !raw.authenticationMethods?.trim()) {
    notes.push(tr("未能读取完整的账号认证规则。"));
    return uniform(tr("登录策略未知"), "unknown");
  }
  if (forced) notes.push(tr("PermitRootLogin forced-commands-only 仅允许 root 使用绑定了指定命令的密钥，无法打开交互终端。"));
  if (noPassword) notes.push(tr("PermitRootLogin {0} 禁止 root 使用密码和键盘交互认证。", root));

  const enabled: Record<string, boolean | null> = {
    password: root === "yes" && raw.password,
    publickey: raw.publicKey,
    "keyboard-interactive": root === "yes" && raw.keyboardInteractive,
    "keyboard-interactive:pam": root === "yes" && raw.usePam && raw.keyboardInteractive,
    hostbased: !forced && raw.hostBased,
    "gssapi-with-mic": !forced && raw.gssapi,
    none: root === "yes" && raw.password && raw.permitEmptyPasswords,
  };
  // Each space-separated list is an alternative. A disabled step rules out
  // the whole list, including its otherwise enabled methods.
  const methods = raw.authenticationMethods.trim();
  const defaults = ["password", "publickey", "keyboard-interactive", "hostbased"];
  // Builds without GSSAPI omit its directive entirely.
  if (raw.gssapi != null) defaults.push("gssapi-with-mic");
  const paths = methods === "any"
    ? defaults.map((method) => [method])
    : methods.split(/\s+/).map((list) => list.split(","));
  const baseMethod = (step: string) => step.split(":")[0];
  const possible = paths.filter((path) => !path.some((step) => enabled[baseMethod(step)] === false || enabled[step] === false));
  const allowed = possible.filter((path) => path.every((method) => enabled[method] === true));
  const uncertain = possible.filter((path) => !allowed.includes(path));

  function status(method: string): PolicyStatus {
    const usesMethod = (path: string[]) => path.some((step) => baseMethod(step) === method);
    if (allowed.some((path) => path.length === 1 && usesMethod(path))) {
      return forced ? "forced" : "allowed";
    }
    if (uncertain.some(usesMethod)) return "unknown";
    if (allowed.some(usesMethod)) return forced ? "forced" : "combined";
    return "denied";
  }

  let heading: string;
  if (uncertain.length) {
    heading = tr("登录策略未完全确认");
    notes.push(tr("部分认证方式的状态未知，请查看规则来源。"));
  } else if (!allowed.length) {
    heading = tr("当前账号无可用的认证方式");
  } else if (forced) {
    heading = tr("仅允许密钥执行指定命令");
  } else if (allowed.every((path) => path.length > 1)) {
    heading = tr("登录需要组合认证");
  } else if (allowed.some((path) => path.length > 1) || allowed.length > 3) {
    heading = tr("允许多种登录方式");
  } else {
    const labels = allowed.map(([method]) => names[method]);
    heading = labels.length === 1 ? tr("仅允许{0}登录", labels[0]) : tr("允许{0}登录", labels.reduce((a, b) => tr("{0}或{1}", a, b)));
  }
  if (methods !== "any") {
    notes.push(`AuthenticationMethods ${methods}`);
    if (raw.usePam === false && methods.includes("keyboard-interactive:pam")) {
      notes.push(tr("UsePAM no 禁用了需要 PAM 的键盘交互认证。"));
    }
    if (allowed.length === 1 && allowed[0].length > 1) {
      const steps = allowed[0].map((method) => names[method]);
      notes.push(allowed[0].join(",") === "publickey,publickey"
        ? tr("需要依次验证两把不同的密钥。")
        : tr("验证顺序：{0}。", steps.join(" → ")));
    } else if (allowed.some((path) => path.length > 1)) {
      const steps = allowed.map((path) => path.map((method) => names[method]).join(" → "));
      notes.push(tr("可选择「{0}」完成认证。", steps.join(tr("」或「"))));
    }
  }
  return {
    heading, notes,
    password: status("password"),
    keyboardInteractive: status("keyboard-interactive"),
    publicKey: status("publickey"),
  };
}
