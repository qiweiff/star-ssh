import { expect, it } from "vitest";
import { decode, describeChanges, encode, newInbound, newUser, protocols, shareLink, validateInbound, type Inbound, type Protocol } from "./model";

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
  for (const patch of [{ cert: "" }, { host: "*.example.com" }, { port: 65536 }, { path: "bad" },
    { users: [] }, { users: [...row.users, ...row.users] }, { protocol: "socks" as const }]) {
    expect(validateInbound({ ...row, ...patch }, [], -1)).toBeTruthy();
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
