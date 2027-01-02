import { tr } from "../../../../i18n";
import type { Inbound } from "./model";
import { endpoint, validHost } from "./reality";

export function socketListener(listen: string) {
  return listen.startsWith("/") || listen.startsWith("@");
}

export function localListener(listen: string) {
  return /^(127\.\d+\.\d+\.\d+|::1|\[::1\]|localhost)$/i.test(listen) || socketListener(listen);
}

type Listener = Pick<Inbound, "listen" | "port">;
type Review = Listener & {
  protocol: string; security: string; encrypted?: boolean; vision?: boolean; ws?: boolean;
  anonymous?: boolean; usernames?: string[]; emptyPassword?: boolean; missingCert?: boolean; sni?: string[]; target?: string;
};

const conflict = () => tr("监听地址和端口可能重叠。配置校验不会占用端口，实际启动时可能失败。");
const wildcard = (listen: string) => !listen || ["0.0.0.0", "::", "[::]"].includes(listen);

// Scan port ranges without expanding them. In the form only report conflicts with the edited row.
function overlaps(rows: Listener[], focus?: Listener) {
  const ranges = rows.flatMap(row => {
    const socket = socketListener(row.listen);
    const ports = socket ? ["socket"] : String(row.port).split(",");
    return ports.map(part => {
      const match = /^(\d+)(?:-(\d+))?$/.exec(part.trim());
      // A socket or an environment variable can only be compared by its literal name.
      const group = match ? "" : part.trim();
      const start = match ? Number(match[1]) : 1;
      return { row, group, start, end: match?.[2] ? Number(match[2]) : start };
    });
  });
  const others = new Map<string, number>(), edited = new Map<string, number>();
  for (const { row, group, start, end } of ranges.sort((a, b) => a.start - b.start)) {
    if (!start && !end) continue;
    const any = group + ":*", all = group + ":all";
    const key = wildcard(row.listen) ? any : group + ":ip:" + row.listen;
    const prior = focus && row !== focus ? edited : others;
    if (Math.max(prior.get(key === any ? all : key) ?? -1, prior.get(any) ?? -1) >= start) return true;
    const own = row === focus ? edited : others;
    own.set(key, Math.max(own.get(key) ?? -1, end));
    own.set(all, Math.max(own.get(all) ?? -1, end));
  }
  return false;
}

function targetsListener(item: Listener, target: { host: string; port: number }, serverHost?: string) {
  if (socketListener(item.listen) || (typeof item.port !== "number" && typeof item.port !== "string")) return false;
  const host = target.host.toLowerCase();
  const listen = item.listen.toLowerCase().replace(/^\[|\]$/g, "");
  const sameHost = host === listen
    || (localListener(listen) && localListener(host) && [host, listen].includes("localhost"))
    || (wildcard(listen) && (wildcard(host) || localListener(host) || host === serverHost?.toLowerCase()));
  return sameHost && overlaps([item, { listen: item.listen, port: target.port }], item);
}

function warnings(item: Review, serverHost?: string) {
  const { protocol, security, listen, usernames = [] } = item;
  const result: string[] = [];
  if (!listen) result.push(tr("监听地址留空时，Xray 会监听所有网卡。请确认允许其他设备访问。"));
  if (item.emptyPassword && !item.anonymous) result.push(tr("存在密码为空的用户，请检查该账号的访问权限。"));
  if (protocol === "socks") {
    if (item.anonymous) result.push(tr("SOCKS 未启用认证，任何能访问此端口的人都可以使用代理。请限制访问来源。"));
    else if (!usernames.length) result.push(tr("SOCKS 没有可用账号，但端口仍在监听。请勿依赖空用户列表阻止访问，尤其是 HTTP 代理请求。"));
    else {
      if (usernames.includes("")) result.push(tr("SOCKS 用户名为空，部分客户端无法登录。"));
      if (new Set(usernames).size !== usernames.length) result.push(tr("SOCKS 存在同名账号，后面的密码会覆盖前面的密码。"));
    }
  }
  if (item.vision && (security === "none" || item.ws)) result.push(tr("当前传输方式下 Vision 可能无法连接，建议搭配 TCP 和 TLS 或 REALITY。"));
  if (item.missingCert) result.push(tr("未选择 TLS 证书，客户端可能无法完成握手。"));
  if (item.sni?.some(name => !validHost(name) || /^\d+(?:\.\d+){3}$/.test(name))) {
    result.push(tr("请核对服务器名称（SNI），应填写目标站点支持的域名。"));
  }
  if (security === "reality" && item.target) {
    const target = endpoint(item.target);
    if (target && targetsListener(item, target, serverHost)) {
      result.push(tr("REALITY 目标可能指向当前入站，循环连接会耗尽内存。请检查目标地址和端口。"));
    } else if (!target && !socketListener(item.target) && !/^\d+$/.test(item.target)) {
      result.push(tr("请核对 REALITY 目标地址和端口，格式不正确可能导致握手失败。"));
    }
  }
  if (localListener(listen)) return result;
  if (security === "reality") result.push(tr("REALITY 会转发未认证流量，请使用可信且允许转发的目标站点。"));
  if (security === "none" && !item.encrypted) {
    if (protocol === "socks") result.push(item.anonymous ? tr("SOCKS 流量将明文传输。") : tr("SOCKS 账号、密码和流量将明文传输。请用防火墙限制来源，避免直接暴露到公网。"));
    if (protocol === "vmess") result.push(tr("VMess 自带加密，当前未启用额外的传输保护。建议限制可连接的来源。"));
    if (protocol === "vless" || protocol === "trojan") result.push(tr("{0} 当前未启用加密，Xray 客户端可能拒绝连接公网地址。建议使用 TLS 或 REALITY。", protocol === "vless" ? "VLESS" : "Trojan"));
  }
  return result;
}

export function inboundWarnings(row: Inbound, others: Inbound[], index: number, serverHost?: string) {
  const result = warnings({
    ...row, security: row.reality ? "reality" : row.cert || row.tls ? "tls" : "none",
    ws: !!row.path, missingCert: row.tls && !row.cert, usernames: row.users.map(u => u.name),
    emptyPassword: ["trojan", "socks"].includes(row.protocol) && row.users.some(u => !u.secret),
    sni: row.reality?.serverNames ?? (row.host ? [row.host] : []), target: row.reality?.target,
  }, serverHost);
  if (overlaps([...others.filter((_, i) => i !== index), row], row)) result.push(conflict());
  return result;
}

type Outbound = {
  protocol?: string; tag?: string; settings?: { firewall?: unknown; finalRules?: unknown };
};
type Config = { outbounds?: Outbound[]; routing?: { rules?: { outboundTag?: string }[] } };

export const usesFinalRules = (version?: string) => version === "26.11.9";

export function logWarning(text: string) {
  if (/target blocked by a (?:firewall rule|finalrule)/i.test(text)) {
    return tr("日志中有 Xray 出站拦截记录。请核对目标 IP 和 SSH 端口。Xray 的内建规则也可能拦截私网连接。需要放行时，请查看「路由规则」，自定义配置请核对 JSON。");
  }
}

function firewallInfo(doc: Config, legacy: boolean) {
  let configured = false, filters = false, unsupported = false, mixed = false;
  if (Array.isArray(doc?.outbounds)) for (const row of doc.outbounds) {
    if (row?.protocol !== "freedom" && row?.protocol !== "direct") continue;
    const { firewall, finalRules } = row.settings ?? {};
    if (Array.isArray(firewall) && Array.isArray(finalRules)) mixed = true;
    if (legacy && Array.isArray(firewall) && firewall.length) unsupported = true;
    const rules = legacy ? finalRules : firewall ?? finalRules;
    if (!Array.isArray(rules) || !rules.length) continue;
    configured = true;
    if (rules.some(rule => rule?.action !== "allow")) filters = true;
  }
  return { configured, filters, unsupported, mixed };
}

// A declared but unused blackhole is part of the default visual configuration.
function hasBlockingRoute(doc: Config) {
  if (!Array.isArray(doc.outbounds)) return false;
  const blocked = new Set<string>();
  for (const [index, row] of doc.outbounds.entries()) {
    if (row?.protocol !== "blackhole" && row?.protocol !== "block") continue;
    if (index === 0) return true;
    if (typeof row.tag === "string" && row.tag) blocked.add(row.tag);
  }
  return Array.isArray(doc.routing?.rules) && doc.routing.rules.some(rule =>
    typeof rule?.outboundTag === "string" && blocked.has(rule.outboundTag));
}

// Never echo credentials or user-defined rules into a notice. Detect configuration,
// not whether a particular connection will match it.
export function configWarnings(text: string, context?: { original: string; review: boolean; version?: string }): string[] {
  let doc;
  try { doc = JSON.parse(text); } catch { return []; }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return [];
  const messages = new Set<string>();
  const legacy = usesFinalRules(context?.version);
  const firewall = firewallInfo(doc, legacy);
  if (firewall.mixed) {
    messages.add(tr("同一出站同时配置了 firewall 和 finalRules。26.11.9 只读 finalRules，26.12.22 优先读取 firewall，即使它是空数组。"));
  } else if (firewall.unsupported) {
    messages.add(tr("Xray 26.11.9 不读取 firewall。请切换到支持该字段的版本，或在 JSON 中核对规则后手动改用 finalRules。"));
  }
  if (firewall.configured) {
    if (firewall.filters) {
      messages.add(tr("直连出站配置了防火墙。若 HTTPS 正常但 SSH 不通，请在 JSON 中按顺序检查 firewall 或 finalRules，核对目标 IP（含节点自身）和 SSH 端口（通常为 TCP 22）。"));
    } else {
      messages.add(tr("直连出站包含放行规则。请确认使用该出站的所有用户都应能访问这些目标。未匹配的私网连接仍可能被 Xray 拦截。"));
    }
  } else if (context?.review && context.original !== text && context.original) {
    try {
      if (firewallInfo(JSON.parse(context.original), legacy).configured) messages.add(tr("新配置将移除原有的出站防火墙规则。请确认这是你希望的更改。"));
    } catch { /* The original file may not be valid JSON. */ }
  }
  if (hasBlockingRoute(doc)) {
    messages.add(tr("默认出站或路由规则使用了阻断出站。若 SSH 不通，请检查对应入站和目标地址是否匹配阻断规则。"));
  }
  const rows = doc.inbounds;
  if (context?.review === false || !Array.isArray(rows)) return [...messages];
  const binds: Listener[] = [];
  for (const row of rows) {
    if (!["vless", "vmess", "trojan", "socks"].includes(row?.protocol)) continue;
    const listen = typeof row.listen === "string" ? row.listen : "0.0.0.0";
    if (socketListener(listen) || typeof row.port === "number" || typeof row.port === "string") {
      binds.push({ listen, port: row.port });
    }
    const settings = row.settings, stream = row.streamSettings;
    const security = stream?.security || "none";
    const reality = security === "reality" && stream?.realitySettings;
    const tls = security === "tls" && stream?.tlsSettings;
    const users = settings?.accounts ?? settings?.clients ?? settings?.users;
    const list = Array.isArray(users) ? users : [];
    for (const message of warnings({
      listen, port: row.port, protocol: row.protocol, security, ws: stream?.network === "ws",
      encrypted: row.protocol === "vless" && settings?.decryption && settings.decryption !== "none",
      anonymous: row.protocol === "socks" && settings?.auth !== "password", usernames: list.map(u => u?.user),
      emptyPassword: list.some(u => row.protocol === "socks" ? u?.pass === "" : row.protocol === "trojan" && u?.password === ""),
      vision: !!settings?.flow || list.some(u => u?.flow),
      missingCert: security === "tls" && !tls?.certificates?.length,
      sni: Array.isArray(reality?.serverNames) ? reality.serverNames : tls?.serverName ? [tls.serverName] : [],
      target: typeof reality?.target === "string" ? reality.target : undefined,
    })) messages.add(message);
  }
  if (overlaps(binds)) messages.add(conflict());
  return [...messages];
}
