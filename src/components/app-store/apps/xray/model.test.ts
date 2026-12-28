import { expect, it } from "vitest";
import { clientSettings, configWarnings, decode, describeChanges, encode, newInbound, newUser, protocols, shareLink, validateInbound, visionFlow, type Inbound, type Protocol } from "./model";
import { newReality, normalizeReality, publicKeyForClient, validateReality } from "./reality";

function example(protocol: Protocol = "vless"): Inbound {
  return {
    ...newInbound([]), tag: "办公入口", protocol, users: [newUser("工作电脑", protocol)],
    ...(protocol !== "socks" && { listen: "0.0.0.0", host: "service.example.com", cert: "测试证书", path: "/work" }),
  };
}

it.each(protocols)("round trips %s without losing credentials, logs or the selected outbound", protocol => {
  const row = example(protocol);
  row.exit = "block";
  const model = { inbounds: [row], log: { loglevel: "warning" } };
  const text = encode(model);
  expect(decode(text)).toEqual(model);
  expect(text).not.toContain("PRIVATE KEY");
  expect(newUser("工作电脑", protocol).secret).not.toBe(row.users[0].secret);
  if (protocol !== "socks") {
    const alias = text.replace('"users":', '"clients":');
    expect(encode(decode(alias)!)).toBe(alias);
  }
});

it("keeps manual options, custom routing and unsupported configs strictly in the JSON editor", () => {
  const original = JSON.parse(encode({ inbounds: [example()] }));
  expect(decode("")).toEqual({ inbounds: [] });
  expect(decode("{broken")).toBeUndefined();
  expect(decode(JSON.stringify({ ...original, dns: { servers: [] } }))).toBeUndefined();
  original.inbounds[0].settings.users[0].flow = "custom";
  expect(decode(JSON.stringify(original))).toBeUndefined();
  delete original.inbounds[0].settings.users[0].flow;
  original.routing.rules[0].domain = ["domain:example.com"];
  expect(decode(JSON.stringify(original))).toBeUndefined();
});

it("checks bind addresses, ports, paths and user identities before applying", () => {
  const row = example();
  expect(newInbound([row])).toMatchObject({ port: row.port + 1, listen: "127.0.0.1" });
  expect(validateInbound(row, [row], 0)).toBeUndefined();
  expect(validateInbound({ ...row, tag: "其他" }, [row], -1)).toContain("端口");
  for (const patch of [{ host: "*.example.com" }, { port: 65536 }, { path: "bad" },
    { users: [] }, { users: [...row.users, ...row.users] }]) {
    expect(validateInbound({ ...row, ...patch }, [], -1)).toBeTruthy();
  }
});

function external(protocol: Protocol = "vless"): Inbound {
  return { ...example(protocol), listen: "0.0.0.0", path: "", host: "", cert: "" };
}

it.each(protocols)("lets Xray validate external %s without TLS and warns on review", protocol => {
  const row = external(protocol);
  const text = encode({ inbounds: [row] });
  expect(validateInbound(row, [], -1)).toBeUndefined();
  expect(decode(text)?.inbounds[0]).toEqual(row);
  const stream = JSON.parse(text).inbounds[0].streamSettings;
  expect(stream).toEqual({ network: "tcp", security: "none" });
  expect(configWarnings(text)).toHaveLength(1);
  expect(configWarnings(encode({ inbounds: [{ ...row, listen: "127.0.0.1" }] }))).toEqual([]);
  const user = row.users[0];
  expect(shareLink(row, user)).toBeUndefined();
  const link = shareLink(row, user, clientSettings(row, "ssh.example.org"))!;
  if (protocol === "socks") expect(link).toBeUndefined();
  else if (protocol === "vmess") {
    const vmess = JSON.parse(atob(link.slice(8)));
    expect(vmess).toMatchObject({ add: "ssh.example.org", sni: "", tls: "" });
  } else {
    const url = new URL(link);
    expect(url.host).toBe("ssh.example.org:8443");
    expect(url.searchParams.get("security")).toBe("none");
    expect(url.searchParams.has("sni")).toBe(false);
  }
});

it("warns for custom JSON without assuming that every non-TLS transport is unencrypted", () => {
  const config = { inbounds: [{ protocol: "socks" }, { protocol: "socks" },
    { protocol: "vless", settings: { decryption: "custom" } }, { protocol: "trojan", listen: "::1" }] };
  expect(configWarnings(JSON.stringify(config))).toEqual([expect.stringContaining("明文")]);
  expect(configWarnings("{broken")).toEqual([]);
  expect(configWarnings(encode({ inbounds: [example()] }))).toEqual([]);
});

it("matches the X25519 public key produced by WebCrypto", async () => {
  const keys = await crypto.subtle.generateKey("X25519", true, ["deriveBits"]) as CryptoKeyPair;
  const { d, x } = await crypto.subtle.exportKey("jwk", keys.privateKey);
  expect(publicKeyForClient(d!)).toBe(x);
});

function withReality(protocol: Protocol = "vless"): Inbound {
  return { ...external(protocol), reality: normalizeReality({ ...newReality(), target: "target.example.org" }),
    ...(protocol === "vless" && { vision: true }) };
}

it.each(protocols)("keeps REALITY credentials and client settings separate for %s", protocol => {
  const row = withReality(protocol);
  const settings = row.reality!;
  expect(settings.target).toBe("target.example.org:443");
  expect(settings.serverNames).toEqual(["target.example.org"]);
  expect(settings.shortIds[0]).toMatch(/^[a-f0-9]{16}$/);
  settings.serverNames.push("alt.example.org");
  settings.shortIds.push("", "00");
  const text = encode({ inbounds: [row] });
  expect(decode(text)?.inbounds[0]).toEqual(row);
  expect(JSON.parse(text).inbounds[0].streamSettings).toEqual({ network: "tcp", security: "reality", realitySettings: settings });
  const client = clientSettings(row, "[2001:db8::7]:11944");
  expect(client).toMatchObject({ host: "2001:db8::7", port: 11944, sni: settings.serverNames[0], fp: "chrome",
    sid: settings.shortIds[0], pbk: publicKeyForClient(settings.privateKey) });
  expect(JSON.stringify(client)).not.toContain(settings.privateKey);
  const link = shareLink(row, row.users[0], client);
  if (protocol === "socks") return expect(link).toBeUndefined();
  expect(link).not.toContain(settings.privateKey);
  const url = new URL(link!);
  expect(url.host).toBe("[2001:db8::7]:11944");
  expect(Object.fromEntries(url.searchParams)).toMatchObject({ security: "reality", sni: settings.serverNames[0], fp: "chrome",
    pbk: publicKeyForClient(settings.privateKey), sid: settings.shortIds[0], type: "tcp" });
  expect(url.searchParams.get("flow")).toBe(protocol === "vless" ? visionFlow : null);
});

it("rejects unsupported combinations and keeps unknown REALITY options or mixed flows in JSON", () => {
  const row = withReality();
  const settings = row.reality!;
  for (const invalid of [{ target: "https://example.com" }, { target: "example.com:65536" },
    { serverNames: ["*.example.com"] }, { shortIds: ["abc"] }, { shortIds: ["zz"] },
    { shortIds: ["001122334455667788"] }, { shortIds: [] }, { privateKey: "invalid" }]) {
    expect(validateReality({ ...settings, ...invalid })).toBeTruthy();
  }
  expect(validateInbound({ ...row, path: "/" }, [], -1)).toContain("WebSocket");
  expect(validateInbound({ ...row, cert: "cert" }, [], -1)).toContain("TLS");
  expect(validateInbound({ ...external(), vision: true }, [], -1)).toContain("Vision");
  for (const bad of ["0.0.0.0", "::", "test.invalid/path", "a@b.com", "https://example.org", "server:70000"]) {
    expect(clientSettings(row, bad)).toBeUndefined();
  }
  const raw = JSON.parse(encode({ inbounds: [row] }));
  raw.inbounds[0].streamSettings.realitySettings.show = true;
  expect(decode(JSON.stringify(raw))).toBeUndefined();
  delete raw.inbounds[0].streamSettings.realitySettings.show;
  raw.inbounds[0].settings.users.push({ id: crypto.randomUUID(), email: "other" });
  expect(decode(JSON.stringify(raw))).toBeUndefined();
});

it("never prints REALITY credentials in a change report or warning", () => {
  const before = withReality(), after = withReality();
  const text = encode({ inbounds: [after] });
  const report = describeChanges(encode({ inbounds: [before] }), text).concat(configWarnings(text)).join(" ");
  expect(report).toContain("更换 REALITY 密钥");
  expect(report).toContain("Short ID");
  for (const r of [before, after]) {
    expect(report).not.toContain(r.reality!.privateKey);
    expect(report).not.toContain(r.reality!.shortIds[0]);
  }
});

it("generates per-user links with the public domain, transport and encoded credentials", () => {
  const row = example();
  const client = row.users[0];
  const url = new URL(shareLink(row, client)!);
  expect(url.protocol).toBe("vless:");
  expect(url.username).toBe(client.secret);
  expect(url.host).toBe("service.example.com:8443");
  expect(Object.fromEntries(url.searchParams.entries())).toMatchObject({
    path: "/work", type: "ws", security: "tls", sni: row.host, host: row.host, encryption: "none",
  });
  expect(decodeURIComponent(url.hash)).toContain(client.name);
  const trojan = new URL(shareLink({ ...row, protocol: "trojan", path: "" }, { ...client, secret: "p?ss@/#" })!);
  expect(decodeURIComponent(trojan.username)).toBe("p?ss@/#");
  expect(trojan.searchParams.get("type")).toBe("tcp");
  expect(trojan.searchParams.has("path")).toBe(false);
  const vmess = shareLink({ ...row, protocol: "vmess" }, client)!;
  const decoded = Uint8Array.from(atob(vmess.slice("vmess://".length)), c => c.charCodeAt(0));
  expect(JSON.parse(new TextDecoder().decode(decoded))).toMatchObject({
    add: row.host, id: client.secret, net: "ws", path: row.path, tls: "tls", ps: "办公入口 · 工作电脑",
  });
  expect(shareLink({ ...row, listen: "127.0.0.1" }, client)).toBeUndefined();
  expect(shareLink(example("socks"), client)).toBeUndefined();
  expect(shareLink({ ...row, cert: "" }, client)).toBeUndefined();
});

it("describes removals and credential changes without printing their values", () => {
  const row = example();
  const next = { ...row, users: [newUser(row.users[0].name, row.protocol)], port: 9443 };
  const before = encode({ inbounds: [row] });
  const report = describeChanges(before, encode({ inbounds: [next] })).join(" ");
  expect(report).toContain("凭据");
  expect(report).toContain("9443");
  expect(report).not.toContain(row.users[0].secret);
  expect(report).not.toContain(next.users[0].secret);
  expect(describeChanges(before, encode({ inbounds: [] })).join(" ")).toContain("删除");
});
