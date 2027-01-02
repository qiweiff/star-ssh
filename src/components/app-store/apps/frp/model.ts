import { mark } from "../../../../i18n";
export const protocols = ["tcp", "udp", "http", "https"] as const;
type Protocol = typeof protocols[number];
type Auth = { method: "token"; token: string };
type PortRange = { single: number } | { start: number; end: number };

export type ServerConfig = {
  bindPort: number;
  auth: Auth;
  vhostHTTPPort?: number;
  vhostHTTPSPort?: number;
  allowPorts?: PortRange[];
};
export type ClientConfig = {
  serverAddr: string;
  serverPort: number;
  auth: Auth;
  proxies: Tunnel[];
};
export type Tunnel = {
  name: string;
  type: Protocol;
  enabled: boolean;
  localIP: string;
  localPort: number;
  remotePort?: number;
  customDomains?: string[];
};
export type ServerForm = { port: string; token: string; http: string; https: string; allowed: string };
export type ClientForm = { host: string; port: string; token: string };
export type TunnelForm = {
  name: string; type: Protocol; host: string; port: string; remote: string; domain: string;
};

function port(value: string) {
  if (!/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
    throw new Error(mark("请输入 1 到 65535 之间的端口号"));
  }
  return Number(value);
}

function auth(token: string): Auth {
  if (!token.trim() || token.includes("{{")) throw new Error(mark("请填写有效的认证 Token"));
  return { method: "token", token };
}

function address(value: string) {
  const host = value.trim();
  if (!host || /[\s/?#@\\]/.test(host) || (host.includes(":") && !host.includes("::") && host.split(":").length !== 8)) {
    throw new Error(mark("请填写 IP 或主机名，端口请单独填写"));
  }
  return host;
}

export function newToken() {
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), b => b.toString(16).padStart(2, "0")).join("");
}

export function serverForm(config?: ServerConfig): ServerForm {
  return {
    port: String(config?.bindPort ?? 7000), token: config?.auth.token ?? "",
    http: String(config?.vhostHTTPPort ?? ""), https: String(config?.vhostHTTPSPort ?? ""),
    allowed: config?.allowPorts?.map(p => "single" in p ? p.single : `${p.start}-${p.end}`).join(", ") ?? "",
  };
}

export function serverConfig(form: ServerForm): ServerConfig {
  const config: ServerConfig = { bindPort: port(form.port), auth: auth(form.token) };
  if (form.http) config.vhostHTTPPort = port(form.http);
  if (form.https) config.vhostHTTPSPort = port(form.https);
  const ports = [config.bindPort, config.vhostHTTPPort, config.vhostHTTPSPort].filter(Boolean);
  if (new Set(ports).size !== ports.length) throw new Error(mark("通信端口和两个入口端口不能重复"));
  if (form.allowed.trim()) {
    config.allowPorts = form.allowed.split(/[,，]/).map(part => {
      const range = part.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
      if (!range) throw new Error(mark("允许的端口格式有误，例如 6000-6999, 8000"));
      const start = port(range[1]);
      if (!range[2]) return { single: start };
      const end = port(range[2]);
      if (end < start) throw new Error(mark("起始端口不能大于结束端口"));
      return { start, end };
    });
  }
  return config;
}

export function clientForm(config?: ClientConfig): ClientForm {
  return { host: config?.serverAddr ?? "", port: String(config?.serverPort ?? 7000), token: config?.auth.token ?? "" };
}

export function clientConfig(form: ClientForm, config?: ClientConfig): ClientConfig {
  return { serverAddr: address(form.host), serverPort: port(form.port), auth: auth(form.token), proxies: config?.proxies ?? [] };
}

export function tunnelForm(item?: Tunnel): TunnelForm {
  return { name: item?.name ?? "", type: item?.type ?? "tcp", host: item?.localIP ?? "127.0.0.1",
    port: String(item?.localPort ?? 8080), remote: String(item?.remotePort ?? ""), domain: item?.customDomains?.[0] ?? "" };
}

export function saveTunnel(config: ClientConfig, form: TunnelForm, index: number): ClientConfig {
  const name = form.name.trim();
  if (!name || config.proxies.some((p, i) => p.name === name && i !== index)) throw new Error(mark("隧道名称不能为空或重复"));
  const item: Tunnel = { name, type: form.type, enabled: config.proxies[index]?.enabled ?? true,
    localIP: address(form.host), localPort: port(form.port) };
  if (item.type === "http" || item.type === "https") {
    const domain = form.domain.trim();
    if (!domain || /[\s/:?#@\\,]/.test(domain)) throw new Error(mark("请填写单个域名，无需协议、路径或端口"));
    item.customDomains = [domain];
  } else {
    item.remotePort = port(form.remote);
  }
  const proxies = [...config.proxies];
  if (index === -1) proxies.push(item);
  else proxies[index] = item;
  return { ...config, proxies };
}

export function preview(config: ClientConfig | ServerConfig) {
  return JSON.stringify({ ...config, auth: { method: "token", token: "••••••••" } }, null, 2);
}
