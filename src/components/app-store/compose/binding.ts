export type Binding =
  | { mode: "local" | "all"; port: number }
  | { mode: "ip"; ip: string; port: number }
  | { mode: "none" };

export type BindingDraft = { mode: Binding["mode"]; ip: string; port: number | null };

export const bindingLabels = { local: "仅本机", all: "所有网卡", ip: "指定 IP", none: "不映射端口" };

export function draftBinding(port: number, binding?: Binding): BindingDraft {
  return {
    mode: binding?.mode ?? "local",
    ip: binding?.mode === "ip" ? binding.ip : "",
    port: binding && binding.mode !== "none" ? binding.port : port,
  };
}

function literal(input: string) {
  const ip = input.trim();
  if (ip.includes(":")) {
    if (!/^[a-f\d:.]+$/i.test(ip)) return;
    try {
      const host = new URL(`http://[${ip}]`).hostname.slice(1, -1);
      if (host !== "::" && !host.startsWith("::ffff:") && !/^ff[\da-f]{2}:/.test(host)) return host;
    } catch { /* Not an IPv6 literal. */ }
    return;
  }
  const octets = ip.split(".");
  if (octets.length !== 4 || octets.some(s => !/^(0|[1-9]\d{0,2})$/.test(s) || Number(s) > 255)) return;
  if (ip !== "0.0.0.0" && ip !== "255.255.255.255" && (Number(octets[0]) & 240) !== 224) return ip;
}

// Only the fields of the selected mode may reach the helper. A hidden IP or
// port is kept in the draft while switching options, never in the request.
export function bindingFromDraft({ mode, port, ip }: BindingDraft): Binding | undefined {
  if (mode === "none") return { mode };
  if (!port || !Number.isInteger(port) || port < 1 || port > 65535) return;
  if (mode !== "ip") return { mode, port };
  const host = literal(ip);
  if (host) return { mode, ip: host, port };
}

export function bindingHost(mode: Binding["mode"], ip = "") {
  return mode === "local" ? "127.0.0.1" : mode === "all" ? "0.0.0.0" : ip;
}

export function containerAddress(port: number) {
  return `app:${port}`;
}

export function endpoint(b: Binding) {
  if (b.mode === "none") return;
  const host = bindingHost(b.mode, b.mode === "ip" ? b.ip : "");
  return `${host.includes(":") ? "[" + host + "]" : host}:${b.port}`;
}

export function proxyTarget(b: Binding) {
  return b.mode === "all" ? `127.0.0.1:${b.port}` : endpoint(b);
}

export function sameBinding(a: Binding, b: Binding) {
  return a.mode === b.mode && endpoint(a) === endpoint(b);
}

export function externalBinding(b: BindingDraft | Binding) {
  return b.mode === "all" || (b.mode === "ip" && !/^(127\.|::1$)/.test(literal(b.ip) ?? ""));
}
