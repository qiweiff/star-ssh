import { tr } from "../../../../i18n";
import { x25519 } from "@noble/curves/ed25519.js";

export type RealitySettings = {
  target: string;
  serverNames: string[];
  privateKey: string;
  shortIds: string[];
};

function encodeKey(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeKey(value: string) {
  if (typeof value !== "string" || !/^[\w-]{43}$/.test(value)) return;
  const bytes = Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
  if (encodeKey(bytes) === value) return bytes;
}

export function newPrivateKey() {
  return encodeKey(x25519.utils.randomSecretKey());
}

export function publicKeyForClient(privateKey: string) {
  const bytes = decodeKey(privateKey);
  return bytes && encodeKey(x25519.getPublicKey(bytes));
}

export function newShortId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, "0")).join("");
}

export function newReality(): RealitySettings {
  return { target: "", serverNames: [], privateKey: newPrivateKey(), shortIds: [newShortId()] };
}

export function defaultServerName(target: string) {
  const host = endpoint(target.trim(), 443)?.host;
  return host && !host.includes(":") && !/^[\d.]+$/.test(host) ? host : "";
}

export function normalizeReality(r: RealitySettings): RealitySettings {
  const target = r.target.trim();
  const serverNames = r.serverNames.map(s => s.trim());
  const needsPort = target && !target.includes(":") && !/^\d+$/.test(target) && !/^[/@]/.test(target);
  return {
    target: needsPort ? target + ":443" : target,
    serverNames: serverNames.length ? serverNames : [defaultServerName(target)],
    privateKey: r.privateKey, shortIds: r.shortIds.map(s => s.trim()),
  };
}

export function validHost(host: string) {
  return typeof host === "string" && host.length <= 253 &&
    host.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part));
}

// A client connects to the server, not to REALITY's fallback target.
// Only accept a host (optionally bracketed IPv6) and a numeric port here.
export function endpoint(value: string, defaultPort?: number) {
  const match = /^(\[[\da-f:.]+\]|[^:]+)(?::(\d+))?$/i.exec(value);
  const host = match?.[1] ?? value;
  const port = match?.[2] ? Number(match[2]) : defaultPort;
  if (!port || !Number.isInteger(port) || port < 1 || port > 65535) return;
  if (validHost(host)) return { host, port };
  if (!host.includes(":") || !/^[\da-f:.\[\]]+$/i.test(host)) return;
  try {
    const ipv6 = new URL("http://" + (host.startsWith("[") ? host : "[" + host + "]")).hostname;
    return { host: ipv6.slice(1, -1), port };
  } catch { return; }
}

export function validateReality(settings: RealitySettings) {
  const { target, serverNames, privateKey, shortIds } = settings;
  if (typeof target !== "string" || !target.trim()) return tr("请填写 REALITY 目标地址，例如 example.com:443。");
  if (!Array.isArray(serverNames) || !serverNames.length || !serverNames.every(s => typeof s === "string")) {
    return tr("请填写目标站点支持的服务器名称（SNI）。");
  }
  if (!decodeKey(privateKey)) return tr("请检查 REALITY 私钥，或重新生成密钥。");
  if (!Array.isArray(shortIds) || !shortIds.length ||
    !shortIds.every(id => typeof id === "string" && /^(?:[a-f\d]{2}){0,8}$/i.test(id))) {
    return tr("Short ID 最多 16 位，只能使用偶数位十六进制字符，也可以留空。");
  }
}
