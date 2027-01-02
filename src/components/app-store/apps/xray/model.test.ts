import { expect, it } from "vitest";
import { selectLanguage, tr } from "../../../../i18n";
import { clientSettings, configWarnings, decode, describeChanges, encode, newInbound, newUser, protocols, shareLink, validateInbound, visionFlow, type Inbound, type Protocol } from "./model";
import { newReality, normalizeReality, publicKeyForClient, validateReality } from "./reality";
import { inboundWarnings } from "./warnings";

function example(protocol: Protocol = "vless"): Inbound {
  return {
    ...newInbound([]), tag: "办公入口", protocol, users: [newUser("工作电脑", protocol)],
    ...(protocol !== "socks" && { listen: "0.0.0.0", host: "service.example.com", cert: "测试证书", path: "/work" }),
  };
}

it.each(["en", "ru"] as const)("separates the inbound name from the change in %s", locale => {
  selectLanguage(locale);
  try {
    const row = { ...example(), tag: "web" };
    const added = encode({ inbounds: [row] });
    const label = tr("「{0}」", row.tag);
    expect(describeChanges("", added).join(" ")).toContain(`${label} VLESS`);
    const changed = encode({ inbounds: [{ ...row, users: [] }] });
    expect(describeChanges(added, changed).join(" ")).toContain(`${label} `);
  } finally {
    selectLanguage("system");
  }
});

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

it("keeps invalid ports, duplicate tags and duplicate named credentials out of the visual model", () => {
  const row = example();
  expect(newInbound([row])).toMatchObject({ port: Number(row.port) + 1, listen: "127.0.0.1" });
  expect(validateInbound(row, [row], 0)).toBeUndefined();
  expect(validateInbound({ ...row, port: 1234 }, [row], -1)).toContain("同名入站");
  for (const patch of [{ port: 65536 }, { port: -1 }, { port: "" }, { users: [...row.users, ...row.users] }]) {
    expect(validateInbound({ ...row, ...patch }, [], -1)).toBeTruthy();
  }
  const users = [newUser("Demo", "vmess"), newUser("demo", "vmess")];
  for (const protocol of ["vless", "vmess", "trojan"] as const) {
    expect(validateInbound({ ...row, protocol, users }, [], -1)).toContain("大小写");
  }
  expect(validateInbound({ ...row, protocol: "socks", users }, [], -1)).toBeUndefined();
});

it.each(protocols)("allows zero users in %s and keeps its listener and route after reloading", protocol => {
  const row = { ...example(protocol), exit: "block" as const };
  const empty = { ...row, users: [] };
  const text = encode({ inbounds: [empty] });
  expect(validateInbound(empty, [], -1)).toBeUndefined();
  expect(decode(text)?.inbounds).toEqual([empty]);
  const { settings } = JSON.parse(text).inbounds[0];
  if (protocol === "socks") expect(settings).toEqual({ auth: "password", accounts: [] });
  else {
    expect(settings.users).toEqual([]);
    const legacy = text.replace('"users":', '"clients":');
    expect(encode(decode(legacy)!)).toEqual(legacy);
  }
  const report = describeChanges(encode({ inbounds: [row] }), text).join(" ");
  expect(report).toContain("移除用户");
  expect(report).not.toContain("删除");
  expect(text).not.toContain(row.users[0].secret);
});

it("allows the same port on separate addresses and warns without blocking overlap", () => {
  const first = { ...example(), listen: "127.0.0.2" };
  const other = { ...first, tag: "second", listen: "127.0.0.3", path: "stream?ed=2048" };
  expect(validateInbound(other, [first], -1)).toBeUndefined();
  expect(configWarnings(encode({ inbounds: [first, other] }))).toEqual([]);
  for (const listen of ["127.0.0.2", "0.0.0.0", "::"]) {
    const overlap = { ...other, listen };
    const text = encode({ inbounds: [first, overlap] });
    expect(decode(text)?.inbounds[1]).toEqual(overlap);
    expect(configWarnings(text).join(" ")).toContain("重叠");
    expect(inboundWarnings(overlap, [first], -1).join(" ")).toContain("重叠");
  }
});

it("checks port lists and intersecting ranges in both the editor and the JSON review", () => {
  const row = { ...example(), port: "8000,8081-8083", listen: "127.0.0.1" };
  const other = { ...row, tag: "b", listen: "0.0.0.0" };
  for (const port of [8000, 8082, "8083-9000", "8001-8082", "1,7999-8000"]) {
    const second = { ...other, port };
    expect(validateInbound(row, [second], -1)).toBeUndefined();
    expect(configWarnings(encode({ inbounds: [row, second] })).join(" ")).toContain("重叠");
    expect(inboundWarnings(row, [second], -1).join(" ")).toContain("重叠");
    expect(inboundWarnings(second, [row], -1).join(" ")).toContain("重叠");
    expect(inboundWarnings({ ...row, port: 9700 }, [row, second], -1)).toEqual([]);
  }
  expect(configWarnings(encode({ inbounds: [row, { ...other, port: "8001-8080" }] }))).toEqual([]);
  expect(configWarnings(encode({ inbounds: [row, { ...other, listen: "127.0.0.2" }] }))).toEqual([]);
});

it.each(["socks", "trojan"] as const)("warns on an imported blank %s password without changing it", protocol => {
  const row = { ...example(protocol), listen: "", users: [{ name: "demo", secret: "" }] };
  const text = encode({ inbounds: [row] });
  expect(decode(text)?.inbounds[0]).toEqual(row);
  for (const report of [configWarnings(text), inboundWarnings(row, [], -1)]) {
    expect(report.join(" ")).toContain("密码为空");
    expect(report.join(" ")).toContain("所有网卡");
  }
  for (const protocol of ["vless", "vmess"] as const) {
    const changed = { ...row, protocol };
    expect(validateInbound(changed, [], -1)).toContain("ID 不能为空");
    expect(decode(encode({ inbounds: [changed] }))).toBeUndefined();
  }
});

it("keeps Xray listener syntax and only needs an unambiguous port for a share link", () => {
  for (const port of ["8500-8505", "8080,8082", "env:PORT", 0]) {
    const row = { ...example(), port, listen: "2001:db8::7" };
    expect(decode(encode({ inbounds: [row] }))?.inbounds).toEqual([row]);
    expect(clientSettings(row)).toBeUndefined();
    expect(clientSettings(row, "public.example.org:443")?.port).toBe(443);
  }
  for (const listen of ["::1", "localhost", "127.0.0.2", "/run/test.sock", "@socket"]) {
    const row = { ...external(), listen };
    expect(shareLink(row, row.users[0], clientSettings(row, "public.example.org"))).toBeUndefined();
    expect(configWarnings(encode({ inbounds: [row] }))).toEqual([]);
  }
});

it("keeps long names, WS queries, optional email and TLS without a selected certificate", () => {
  const row = { ...example(), tag: "long".repeat(60), path: "/test?ed=2048", host: "*.example.org",
    cert: "", tls: true as const, users: [newUser("", "vless"), newUser("", "vless")] };
  const text = encode({ inbounds: [row] });
  expect(decode(text)?.inbounds[0]).toEqual(row);
  expect(configWarnings(text).join(" ")).toContain("证书");
  const uri = new URL(shareLink(row, row.users[0], clientSettings(row, "edge.example.org"))!);
  expect(uri.searchParams.get("path")).toBe(row.path);
  expect(uri.searchParams.get("security")).toBe("tls");
});

it("does not silently enable anonymous SOCKS or collapse duplicate accounts", () => {
  const row = example("socks");
  row.users.push(newUser(row.users[0].name, row.protocol));
  const text = encode({ inbounds: [row] });
  expect(decode(text)?.inbounds[0]).toEqual(row);
  expect(configWarnings(text).join(" ")).toContain("覆盖");
  const empty = { ...row, users: [] };
  const anonymous = { ...empty, anonymous: true as const };
  expect(configWarnings(encode({ inbounds: [empty] })).join(" ")).toContain("空用户");
  const next = encode({ inbounds: [anonymous] });
  expect(decode(next)?.inbounds[0]).toEqual(anonymous);
  expect(configWarnings(next).join(" ")).toContain("未启用认证");
  expect(describeChanges(text, next).join(" ")).toContain("无需认证");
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
  expect(configWarnings(JSON.stringify(config))).toEqual([expect.stringContaining("未启用认证"), expect.stringContaining("明文")]);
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

it("warns about REALITY loops and IP server names without blocking a save or flagging external targets", () => {
  const row = withReality();
  row.port = "8440-8450,443";
  row.reality!.target = "127.0.0.1:8443";
  row.reality!.serverNames = ["192.0.2.5"];
  expect(validateInbound(row, [], -1)).toBeUndefined();
  for (const messages of [inboundWarnings(row, [], -1), configWarnings(encode({ inbounds: [row] }))]) {
    expect(messages.join(" ")).toContain("循环连接");
    expect(messages.join(" ")).toContain("SNI");
  }
  row.reality!.target = "192.0.2.5:8443";
  expect(inboundWarnings(row, [], -1, "192.0.2.5").join(" ")).toContain("循环连接");
  for (const target of ["104.16.124.96:443", "localhost:9443", "127.0.0.1:8442"]) {
    row.reality!.target = target;
    if (target === "127.0.0.1:8442") row.listen = "192.0.2.5";
    expect(inboundWarnings(row, [], -1, "192.0.2.5").join(" ")).not.toContain("循环连接");
  }
});

it("retains Vision after removing the last user and adding a new one", () => {
  const row = withReality();
  const empty = encode({ inbounds: [{ ...row, users: [] }] });
  expect(JSON.parse(empty).inbounds[0].settings.flow).toBe(visionFlow);
  const decoded = decode(empty)!.inbounds[0];
  expect(decoded).toEqual({ ...row, users: [] });
  decoded.users.push(newUser("new", "vless"));
  expect(JSON.parse(encode({ inbounds: [decoded] })).inbounds[0].settings.users[0].flow).toBe(visionFlow);
});

it("rejects unsupported combinations and keeps unknown REALITY options or mixed flows in JSON", () => {
  const row = withReality();
  const settings = row.reality!;
  for (const invalid of [{ target: "" }, { serverNames: [] }, { shortIds: ["abc"] }, { shortIds: ["zz"] },
    { shortIds: ["001122334455667788"] }, { shortIds: [] }, { privateKey: "invalid" }]) {
    expect(validateReality({ ...settings, ...invalid })).toBeTruthy();
  }
  expect(validateInbound({ ...row, path: "/" }, [], -1)).toContain("WebSocket");
  expect(validateInbound({ ...row, cert: "cert" }, [], -1)).toContain("TLS");
  for (const target of ["443", "/run/example.sock", "example.com:65536", "https://example.com"]) {
    const reality = { ...settings, target, serverNames: ["*.example.com"] };
    expect(validateReality(reality)).toBeUndefined();
    expect(configWarnings(encode({ inbounds: [{ ...row, reality }] })).join(" ")).toContain("SNI");
  }
  const vision = { ...external(), vision: true as const };
  expect(validateInbound(vision, [], -1)).toBeUndefined();
  expect(configWarnings(encode({ inbounds: [vision] })).join(" ")).toContain("Vision");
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
