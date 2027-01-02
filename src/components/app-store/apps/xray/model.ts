import { tr } from "../../../../i18n";
import { ipLiteral } from "../../../../utils/ipLiteral";
import { endpoint, publicKeyForClient, validateReality, type RealitySettings } from "./reality";
import { localListener, socketListener } from "./warnings";
export { configWarnings } from "./warnings";

// A visual edit must not silently flatten a hand-written Xray configuration.
// Only round-trippable inbounds and simple per-inbound routes are editable here.
export const protocols = ["vless", "vmess", "trojan", "socks"] as const;
export type Protocol = typeof protocols[number];
export const names = { vless: "VLESS", vmess: "VMess", trojan: "Trojan", socks: "SOCKS" };
export type Client = { name: string; secret: string };
export type TcpTarget = { ip: string; port: number };
export type Inbound = {
  tag: string;
  port: number | string;
  listen: string;
  protocol: Protocol;
  cert: string;
  host: string;
  tls?: true;
  anonymous?: true;
  reality?: RealitySettings;
  vision?: true;
  path: string;
  users: Client[];
  clientKey?: "clients" | "users";
  exit: "direct" | "block";
  tcpTargets?: TcpTarget[];
  legacyTargets?: true;
};
export type Model = { inbounds: Inbound[]; log?: unknown };
export type Security = "none" | "tls" | "reality";
export const securityNames = { get none() { return tr("无"); }, tls: "TLS", reality: "REALITY" };
export const visionFlow = "xtls-rprx-vision";

export function securityOf(row: Inbound): Security {
  return row.reality ? "reality" : row.cert || row.tls ? "tls" : "none";
}

export function userLabel(user: Client, index: number) {
  return user.name || tr("用户 {0}", index + 1);
}

export function defaultTag(row: Inbound, others: Inbound[]) {
  const base = `${row.protocol}-${row.port}`;
  const taken = new Set(others.map(r => r.tag));
  let tag = base;
  for (let i = 2; taken.has(tag); i++) tag = `${base}-${i}`;
  return tag;
}
const prefix = "/run/star-ssh-xray/app/starssh-tls-";
const directTag = (tag: string) => `starssh-direct:${tag}`;

export function tcpTargetLabel({ ip, port }: TcpTarget) {
  return `${ip.includes(":") ? "[" + ip + "]" : ip}:${port}`;
}

export function tcpTarget(ip: string, port: number): TcpTarget | undefined {
  const host = ipLiteral(ip);
  if (host && Number.isInteger(port) && port >= 1 && port <= 65535) return { ip: host, port };
}

function base64(value: string) {
  return btoa(Array.from(new TextEncoder().encode(value), b => String.fromCharCode(b)).join(""));
}

function certFile(name: string) {
  return prefix + base64(name).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function newUser(name: string, protocol: Protocol, id = crypto.randomUUID()): Client {
  return { name: name.trim(), secret: protocol === "trojan" || protocol === "socks" ? id.replace(/-/g, "") : id };
}

export function duplicateUsernames(protocol: Protocol, users: Client[]) {
  if (protocol === "socks") return false;
  const names = users.map(u => u.name.toLowerCase()).filter(Boolean);
  return new Set(names).size !== names.length;
}

export function newInbound(existing: Inbound[]): Inbound {
  let port = 8443;
  while (existing.some(i => Number(i.port) === port)) ++port;
  return { tag: "", port, listen: "127.0.0.1", protocol: "vless", cert: "", host: "", path: "", users: [], exit: "direct" };
}

export function validateInbound(row: Inbound, others: Inbound[], index: number) {
  if (!row.tag.trim()) return tr("请填写入站名称。");
  if (others.some((i, j) => j !== index && i.tag === row.tag)) return tr("已有同名入站。");
  if (typeof row.listen !== "string") return tr("请检查监听地址。");
  if (typeof row.port === "number" ? !Number.isInteger(row.port) || row.port < 0 || row.port > 65535
    : typeof row.port !== "string" || !row.port.trim()) return tr("请填写有效的端口或端口范围。");
  if (row.reality) {
    if (row.tls || row.cert || row.path) return tr("REALITY 不能与 TLS 证书或 WebSocket 同时使用。");
    const error = validateReality(row.reality);
    if (error) return error;
  }
  if (row.vision && row.protocol !== "vless") return tr("Vision 需要 VLESS。");
  if (row.cert && certFile(row.cert).length > prefix.length + 210) return tr("托管证书的文件名过长，请使用较短的证书名称。");
  if (row.protocol === "vless" || row.protocol === "vmess") {
    const missing = row.users.findIndex(u => !u.secret);
    if (missing >= 0) return tr("{0} 的用户 ID 不能为空。请先移除空密码用户「{1}」，切换协议后再添加。", names[row.protocol], userLabel(row.users[missing], missing));
  }
  if (duplicateUsernames(row.protocol, row.users)) return tr("此入站已有同名用户，名称不区分大小写。");
}

export function encode(model: Model) {
  const inbounds = model.inbounds.map(r => ({
    tag: r.tag, listen: r.listen, port: r.port, protocol: r.protocol,
    settings: r.protocol === "socks"
      ? { auth: r.anonymous ? "noauth" : "password", [r.clientKey ?? "accounts"]: r.users.map(u => ({ user: u.name, pass: u.secret })) }
      : {
        ...(r.protocol === "vless" && { decryption: "none" }),
        // Preserve the inbound flow across deletion and reload, even without a user to attach it to.
        ...(r.vision && !r.users.length && { flow: visionFlow }),
        [r.clientKey ?? "users"]: r.users.map(u => ({
          email: u.name, [r.protocol === "trojan" ? "password" : "id"]: u.secret,
          ...(r.vision && { flow: visionFlow }),
        })),
      },
    streamSettings: {
      network: r.path ? "ws" : "tcp", security: securityOf(r),
      ...(r.reality && { realitySettings: r.reality }),
      ...(r.path && { wsSettings: { path: r.path } }),
      ...(securityOf(r) === "tls" && { tlsSettings: {
        serverName: r.host,
        certificates: r.cert ? [{ certificateFile: certFile(r.cert) + ".crt", keyFile: certFile(r.cert) + ".key" }] : [],
      } }),
    },
  }));
  // The shared direct outbound always inherits Xray's defaults. Opt-in exceptions
  // belong to just one inbound and stay dormant while that inbound is blocked.
  const outbounds = [
    { tag: "direct", protocol: "freedom" }, { tag: "block", protocol: "blackhole" },
    ...model.inbounds.flatMap(r => r.tcpTargets?.length ? [{
      tag: directTag(r.tag), protocol: "freedom",
      settings: { [r.legacyTargets ? "finalRules" : "firewall"]: r.tcpTargets.map(({ ip, port }) =>
        ({ action: "allow", network: "tcp", ip: [ip], port })) },
    }] : []),
  ];
  const rules = model.inbounds.map(r => ({
    type: "field", inboundTag: [r.tag], outboundTag: r.exit === "direct" && r.tcpTargets?.length ? directTag(r.tag) : r.exit,
  }));
  return JSON.stringify({ log: model.log, inbounds, outbounds, routing: { rules } }, null, 2);
}

function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const right = b as Record<string, unknown>;
  return Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([k, v]) => Object.prototype.hasOwnProperty.call(right, k) && equal(v, right[k]));
}

type RawInbound = {
  tag: string; listen: string; protocol: Protocol; port: Inbound["port"];
  settings: { auth?: string; flow?: string; users?: Record<string, string>[]; clients?: Record<string, string>[]; accounts?: Record<string, string>[] };
  streamSettings?: {
    tlsSettings?: { serverName: string; certificates: { certificateFile: string }[] };
    realitySettings?: RealitySettings;
    wsSettings?: { path: string };
  };
};

function decodeInbound(r: RawInbound, exit: Inbound["exit"]): Inbound {
  const tls = r.streamSettings?.tlsSettings;
  const id = tls?.certificates?.[0]?.certificateFile?.slice(prefix.length, -4);
  const cert = id ? new TextDecoder().decode(Uint8Array.from(atob(id.replace(/-/g, "+").replace(/_/g, "/")), ch => ch.charCodeAt(0))) : "";
  const socks = r.protocol === "socks";
  const rawUsers = (socks ? r.settings.accounts ?? r.settings.users : r.settings.users ?? r.settings.clients)!;
  const users = rawUsers.map(u => ({
    name: u.email ?? u.user, secret: u.id ?? u.password ?? u.pass,
  }));
  if (!protocols.includes(r.protocol) || !["direct", "block"].includes(exit)) throw new Error();
  // Leave non-portable or malformed text in JSON mode, including lone
  // surrogates that would otherwise throw while constructing an import URI.
  for (const s of [r.tag, r.listen, String(r.port), tls?.serverName ?? "", r.streamSettings?.wsSettings?.path ?? "",
    ...users.flatMap(u => [u.name, u.secret])]) {
    if (typeof s !== "string" || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(s)) throw new Error();
  }
  const reality = r.streamSettings?.realitySettings;
  return { tag: r.tag, port: r.port, protocol: r.protocol, listen: r.listen, cert, host: tls?.serverName || "",
    ...(tls && !cert && { tls: true }),
    ...(socks && r.settings.auth === "noauth" && { anonymous: true }),
    ...(reality && { reality: { target: reality.target, serverNames: reality.serverNames, privateKey: reality.privateKey, shortIds: reality.shortIds } }),
    ...((rawUsers[0]?.flow ?? r.settings.flow) === visionFlow && { vision: true }),
    path: r.streamSettings?.wsSettings?.path || "", users, exit,
    ...(socks && r.settings.users ? { clientKey: "users" as const } : r.settings.clients && { clientKey: "clients" as const }) };
}

export function decode(text: string): Model | undefined {
  if (!text) return { inbounds: [] };
  try {
    const doc = JSON.parse(text);
    const targets = new Map<string, Pick<Inbound, "tcpTargets" | "legacyTargets">>();
    for (const outbound of doc.outbounds.slice(2)) {
      const { firewall, finalRules } = outbound.settings;
      const list: TcpTarget[] = [];
      for (const rule of firewall ?? finalRules) {
        const target = tcpTarget(rule.ip[0], rule.port);
        if (!target) return;
        list.push(target);
      }
      if (new Set(list.map(tcpTargetLabel)).size !== list.length) return;
      targets.set(outbound.tag, { tcpTargets: list, ...(finalRules && { legacyTargets: true }) });
    }
    const inbounds: Inbound[] = doc.inbounds.map((r: RawInbound, i: number) => {
      const tag = directTag(r.tag);
      const exit = doc.routing.rules[i].outboundTag;
      const row = decodeInbound(r, exit === tag ? "direct" : exit);
      return { ...row, ...targets.get(tag) };
    });
    const model = { inbounds, log: doc.log };
    if (inbounds.some((r, i) => validateInbound(r, inbounds, i)) || !equal(doc, JSON.parse(encode(model)))) return;
    return model;
  } catch { return; }
}

export function describeChanges(before: string, after: string): string[] {
  const old = decode(before), next = decode(after);
  if (!old || !next) return [tr("替换 JSON 配置，请先核对原始内容。")];
  const lines: string[] = [];
  for (const r of old.inbounds) {
    if (!next.inbounds.some(i => i.tag === r.tag)) lines.push(tr("删除「{0}」和其中的 {1} 个用户", r.tag, r.users.length));
  }
  for (const r of next.inbounds) {
    const prior = old.inbounds.find(i => i.tag === r.tag);
    const label = tr("「{0}」", r.tag);
    const before = new Set(prior?.tcpTargets?.map(tcpTargetLabel));
    const after = new Set(r.tcpTargets?.map(tcpTargetLabel));
    for (const target of after) if (!before.has(target)) lines.push(tr("{0}为此入站的所有用户添加 TCP 放行目标 {1}", label, target));
    for (const target of before) if (!after.has(target)) lines.push(tr("{0}移除 TCP 放行目标 {1}", label, target));
    if (!prior) {
      lines.push(tr("新增{0}{1} · {2}:{3} · 传输安全 {4} · {5} 个用户", label, names[r.protocol], r.listen, r.port, securityNames[securityOf(r)], r.users.length));
      continue;
    }
    if (securityOf(r) !== securityOf(prior)) lines.push(tr("{0}传输安全　{1} → {2}", label, securityNames[securityOf(prior)], securityNames[securityOf(r)]));
    if (r.protocol === "socks" && r.anonymous !== prior.anonymous) lines.push(tr("{0}SOCKS 认证改为{1}", label, r.anonymous ? tr("无需认证") : tr("用户名和密码")));
    if (r.vision !== prior.vision) lines.push(r.vision ? tr("{0}启用 Vision", label) : tr("{0}停用 Vision", label));
    if (r.reality && prior.reality) {
      if (r.reality.target !== prior.reality.target) lines.push(tr("{0}修改 REALITY 目标地址", label));
      if (!equal(r.reality.serverNames, prior.reality.serverNames)) lines.push(tr("{0}修改 REALITY 服务器名称", label));
      if (r.reality.privateKey !== prior.reality.privateKey) lines.push(tr("{0}更换 REALITY 密钥，原链接将失效", label));
      if (!equal(r.reality.shortIds, prior.reality.shortIds)) lines.push(tr("{0}修改 REALITY Short ID，请核对客户端配置", label));
    }
    const fields = { listen: tr("监听地址"), port: tr("端口"), protocol: tr("协议"), cert: tr("证书"), host: tr("域名"), path: tr("传输路径"), exit: tr("出站") };
    for (const key of Object.keys(fields) as (keyof typeof fields)[]) {
      if (r[key] === prior[key]) continue;
      const display = (i: Inbound) => key === "exit" ? (i.exit === "direct" ? tr("直连") : tr("阻断")) : i[key] === "" ? tr("无") : i[key];
      lines.push(tr("{0}{1}　{2} → {3}", label, fields[key], display(prior), display(r)));
    }
    const unmatched = prior.users.map((user, i) => ({ user, i }));
    r.users.forEach((user, i) => {
      const matches = (u: Client) => u.name === user.name;
      let pos = unmatched.findIndex(p => matches(p.user) && p.user.secret === user.secret);
      if (pos < 0) pos = unmatched.findIndex(p => matches(p.user));
      if (pos < 0) lines.push(tr("{0}添加用户「{1}」", label, userLabel(user, i)));
      else if (unmatched.splice(pos, 1)[0].user.secret !== user.secret) lines.push(tr("{0}更换「{1}」的凭据", label, userLabel(user, i)));
    });
    for (const { user, i } of unmatched) lines.push(tr("{0}移除用户「{1}」", label, userLabel(user, i)));
  }
  if (!equal(old.log, next.log)) lines.push(tr("修改日志配置"));
  return lines.length ? lines : [tr("修改 JSON 配置")];
}

// Parameters can be viewed even when there is no single endpoint suitable for a link.
export function clientSecurity(r: Inbound) {
  if (r.reality) {
    const pbk = publicKeyForClient(r.reality.privateKey);
    if (!pbk) return;
    return { sni: r.reality.serverNames[0], pbk, sid: r.reality.shortIds[0], fp: "chrome" };
  }
  return { sni: securityOf(r) === "tls" ? r.host : "" };
}

export function clientSettings(r: Inbound, address = "") {
  if (socketListener(r.listen)) return;
  const server = endpoint(localListener(r.listen) ? r.listen : address || (securityOf(r) === "tls" ? r.host : ""), Number(r.port));
  if (!server || ["0.0.0.0", "::"].includes(server.host)) return;
  const security = clientSecurity(r);
  return security && { ...server, ...security };
}

export function shareLink(r: Inbound, user: Client, client = clientSettings(r)) {
  if (localListener(r.listen) || r.protocol === "socks" || !client) return;
  const network = r.path ? "ws" : "tcp";
  const label = user.name ? r.tag + " · " + user.name : r.tag;
  const { host, port, sni } = client;
  if (r.protocol === "vmess" && !r.reality) {
    return "vmess://" + base64(JSON.stringify({
      v: "2", ps: label, add: host, port: String(port), id: user.secret, aid: "0", scy: "auto",
      net: network, type: "none", host: r.path ? sni || host : "", path: r.path, tls: securityOf(r) === "tls" ? "tls" : "", sni,
    }));
  }
  const params = new URLSearchParams({ type: network, security: securityOf(r) });
  if (sni) params.set("sni", sni);
  if (client.pbk) {
    params.set("pbk", client.pbk);
    params.set("sid", client.sid);
    params.set("fp", client.fp);
  }
  if (r.protocol === "vless") params.set("encryption", "none");
  if (r.vision) params.set("flow", visionFlow);
  if (r.path) { params.set("path", r.path); params.set("host", sni || host); }
  const remote = host.includes(":") ? `[${host}]` : host;
  return `${r.protocol}://${encodeURIComponent(user.secret)}@${remote}:${port}?${params}#${encodeURIComponent(label)}`;
}
