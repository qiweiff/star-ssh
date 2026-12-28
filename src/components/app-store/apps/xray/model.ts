// A visual edit must not silently flatten a hand-written Xray configuration.
// Only round-trippable inbounds and simple per-inbound routes are editable here.
export const protocols = ["vless", "vmess", "trojan", "socks"] as const;
export type Protocol = typeof protocols[number];
export const names = { vless: "VLESS", vmess: "VMess", trojan: "Trojan", socks: "SOCKS" };
export type Client = { name: string; secret: string };
export type Inbound = {
  tag: string;
  port: number;
  listen: "127.0.0.1" | "0.0.0.0";
  protocol: Protocol;
  cert: string;
  host: string;
  path: string;
  users: Client[];
  clientKey?: "clients";
  exit: "direct" | "block";
};
export type Model = { inbounds: Inbound[]; log?: unknown };
const prefix = "/run/star-ssh-xray/app/starssh-tls-";
const outbounds = [{ tag: "direct", protocol: "freedom" }, { tag: "block", protocol: "blackhole" }];

function base64(value: string) {
  return btoa(Array.from(new TextEncoder().encode(value), b => String.fromCharCode(b)).join(""));
}

function certFile(name: string) {
  return prefix + base64(name).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function newUser(name: string, protocol: Protocol): Client {
  const id = crypto.randomUUID();
  return { name: name.trim(), secret: protocol === "trojan" || protocol === "socks" ? id.replace(/-/g, "") : id };
}

export function newInbound(existing: Inbound[]): Inbound {
  let port = 8443;
  while (existing.some(i => i.port === port)) ++port;
  return { tag: "", port, listen: "127.0.0.1", protocol: "vless", cert: "", host: "", path: "", users: [], exit: "direct" };
}

export function validateInbound(row: Inbound, others: Inbound[], index: number) {
  if (!row.tag.trim()) return "请填写入站名称。";
  if (others.some((i, j) => j !== index && i.tag === row.tag)) return "已有同名入站。";
  if (!Number.isInteger(row.port) || row.port < 1 || row.port > 65535) return "请填写 1 到 65535 之间的端口。";
  const collision = others.find((i, j) => j !== index && i.port === row.port);
  if (collision) return `端口 ${row.port} 已分配给「${collision.tag}」。`;
  if (row.listen !== "127.0.0.1" && (!row.cert || row.protocol === "socks")) return "对外监听时请选择 TLS 证书。SOCKS 仅限本机。";
  if (row.cert && (!validHost(row.host) || certFile(row.cert).length > prefix.length + 210)) return "请检查证书名称长度和连接域名。域名不能包含通配符、协议或端口。";
  if (row.path && (!row.path.startsWith("/") || /[\s?#]/.test(row.path))) return "WebSocket 路径应以 / 开头，不能包含空格、查询参数或片段。";
  if (!row.users.length || row.users.some(u => !u.name.trim())) return "请至少保留一个有效用户。";
  if (new Set(row.users.map(u => u.name)).size !== row.users.length) return "此入站已有同名用户。";
}

function validHost(host: string) {
  return host.length <= 253 && host.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part));
}

export function encode(model: Model) {
  const inbounds = model.inbounds.map(r => ({
    tag: r.tag, listen: r.listen, port: r.port, protocol: r.protocol,
    settings: r.protocol === "socks"
      ? { auth: "password", accounts: r.users.map(u => ({ user: u.name, pass: u.secret })) }
      : {
        ...(r.protocol === "vless" && { decryption: "none" }),
        [r.clientKey ?? "users"]: r.users.map(u => ({ email: u.name, [r.protocol === "trojan" ? "password" : "id"]: u.secret })),
      },
    streamSettings: {
      network: r.path ? "ws" : "tcp", security: r.cert ? "tls" : "none",
      ...(r.path && { wsSettings: { path: r.path } }),
      ...(r.cert && { tlsSettings: {
        serverName: r.host,
        certificates: [{ certificateFile: certFile(r.cert) + ".crt", keyFile: certFile(r.cert) + ".key" }],
      } }),
    },
  }));
  const rules = model.inbounds.map(r => ({ type: "field", inboundTag: [r.tag], outboundTag: r.exit }));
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
  tag: string; listen: Inbound["listen"]; protocol: Protocol; port: number;
  settings: { users?: Record<string, string>[]; clients?: Record<string, string>[]; accounts?: Record<string, string>[] };
  streamSettings?: { tlsSettings?: { serverName: string; certificates: { certificateFile: string }[] }; wsSettings?: { path: string } };
};

function decodeInbound(r: RawInbound, exit: Inbound["exit"]): Inbound {
  const tls = r.streamSettings?.tlsSettings;
  const id = tls?.certificates?.[0]?.certificateFile?.slice(prefix.length, -4);
  const cert = id ? new TextDecoder().decode(Uint8Array.from(atob(id.replace(/-/g, "+").replace(/_/g, "/")), ch => ch.charCodeAt(0))) : "";
  const users = (r.protocol === "socks" ? r.settings.accounts : r.settings.users ?? r.settings.clients)!.map(u => ({
    name: u.email ?? u.user, secret: u.id ?? u.password ?? u.pass,
  }));
  if (!protocols.includes(r.protocol) || !["127.0.0.1", "0.0.0.0"].includes(r.listen) ||
    !["direct", "block"].includes(exit) || !users.every(u => typeof u.secret === "string" && u.secret && u.secret.length <= 256)) throw new Error();
  // Leave non-portable or malformed text in JSON mode, including lone
  // surrogates that would otherwise throw while constructing an import URI.
  for (const s of [r.tag, ...users.flatMap(u => [u.name, u.secret])]) {
    if (typeof s !== "string" || !s.trim() || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(s)) throw new Error();
  }
  return { tag: r.tag, port: r.port, protocol: r.protocol, listen: r.listen, cert, host: tls?.serverName || "",
    path: r.streamSettings?.wsSettings?.path || "", users, exit,
    ...(r.settings.clients && { clientKey: "clients" as const }) };
}

export function decode(text: string): Model | undefined {
  if (!text) return { inbounds: [] };
  try {
    const doc = JSON.parse(text);
    const inbounds: Inbound[] = doc.inbounds.map((r: RawInbound, i: number) =>
      decodeInbound(r, doc.routing.rules[i].outboundTag));
    const model = { inbounds, log: doc.log };
    if (inbounds.some((r, i) => validateInbound(r, inbounds, i)) || !equal(doc, JSON.parse(encode(model)))) return;
    return model;
  } catch { return; }
}

export function describeChanges(before: string, after: string): string[] {
  const old = decode(before), next = decode(after);
  if (!old || !next) return ["替换 JSON 配置，请先核对原始内容。"];
  const lines: string[] = [];
  for (const r of old.inbounds) {
    if (!next.inbounds.some(i => i.tag === r.tag)) lines.push(`删除「${r.tag}」和其中的 ${r.users.length} 个用户`);
  }
  for (const r of next.inbounds) {
    const prior = old.inbounds.find(i => i.tag === r.tag);
    const label = `「${r.tag}」`;
    if (!prior) {
      lines.push(`新增${label}${names[r.protocol]} · ${r.listen}:${r.port} · ${r.users.length} 个用户`);
      continue;
    }
    const fields = { listen: "监听地址", port: "端口", protocol: "协议", cert: "证书", host: "域名", path: "传输路径", exit: "出站" };
    for (const key of Object.keys(fields) as (keyof typeof fields)[]) {
      if (r[key] === prior[key]) continue;
      const display = (i: Inbound) => key === "exit" ? (i.exit === "direct" ? "直连" : "阻断") : i[key] || "无";
      lines.push(`${label}${fields[key]}　${display(prior)} → ${display(r)}`);
    }
    for (const u of prior.users) {
      if (!r.users.some(user => user.name === u.name)) lines.push(`${label}移除用户「${u.name}」`);
    }
    for (const u of r.users) {
      const prev = prior.users.find(user => user.name === u.name);
      if (!prev) lines.push(`${label}添加用户「${u.name}」`);
      else if (prev.secret !== u.secret) lines.push(`${label}更换「${u.name}」的凭据`);
    }
  }
  if (!equal(old.log, next.log)) lines.push("修改日志配置");
  return lines.length ? lines : ["修改 JSON 配置"];
}

// Local listeners are not reachable from another device. No credentials go to
// a QR service or to the shared store; rendering and copying stay on-device.
export function shareLink(r: Inbound, user: Client) {
  if (r.listen === "127.0.0.1" || r.protocol === "socks" || !r.cert || !validHost(r.host)) return;
  const network = r.path ? "ws" : "tcp";
  const label = r.tag + " · " + user.name;
  if (r.protocol === "vmess") {
    return "vmess://" + base64(JSON.stringify({
      v: "2", ps: label, add: r.host, port: String(r.port), id: user.secret, aid: "0", scy: "auto",
      net: network, type: "none", host: r.path ? r.host : "", path: r.path, tls: "tls", sni: r.host,
    }));
  }
  const params = new URLSearchParams({ type: network, security: "tls", sni: r.host });
  if (r.protocol === "vless") params.set("encryption", "none");
  if (r.path) { params.set("path", r.path); params.set("host", r.host); }
  return `${r.protocol}://${encodeURIComponent(user.secret)}@${r.host}:${r.port}?${params}#${encodeURIComponent(label)}`;
}
