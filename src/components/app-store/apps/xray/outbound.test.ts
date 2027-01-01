import { expect, it } from "vitest";
import { decode, describeChanges, encode, newInbound, tcpTarget, type Inbound } from "./model";
import { configWarnings, logWarning } from "./warnings";

const first = { ...newInbound([]), tag: "a" };
const second = { ...newInbound([first]), tag: "b" };
const target = { ip: "192.0.2.1", port: 22 };
const rule = { action: "allow", network: "tcp", ip: [target.ip], port: target.port };
const filters = [{ action: "block", ip: ["192.0.2.2"] }, { ...rule, port: 443 }, { action: "block" }];
const live = { original: "", review: false, version: "26.12.22" };
const custom = (settings: unknown, protocol = "freedom") => JSON.stringify({ outbounds: [{ protocol, settings }] });

it("keeps new direct outbounds unrestricted by StarSSH and reports only referenced block routes", () => {
  const text = encode({ inbounds: [first, second] });
  expect(JSON.parse(text).outbounds).toEqual([{ tag: "direct", protocol: "freedom" }, { tag: "block", protocol: "blackhole" }]);
  expect(JSON.parse(text).routing.rules.map((r: { outboundTag: string }) => r.outboundTag)).toEqual(["direct", "direct"]);
  expect(configWarnings(text)).toEqual([]);
  expect(configWarnings(encode({ inbounds: [{ ...first, exit: "block" }] }), live)).toEqual([expect.stringContaining("阻断")]);
  expect(configWarnings(custom({}, "block"), live)).toHaveLength(1);
  expect(configWarnings(JSON.stringify({
    outbounds: [{ tag: "block", protocol: "direct" }, { tag: "unused", protocol: "blackhole" }],
    routing: { rules: [null, { outboundTag: "block" }] },
  }))).toEqual([]);
});

it.each(["firewall", "finalRules"])("keeps %s exceptions scoped to a single inbound across edits", field => {
  const row: Inbound = { ...first, tcpTargets: [target], ...(field === "finalRules" && { legacyTargets: true }) };
  const original = encode({ inbounds: [first, second] });
  const text = encode({ inbounds: [row, second] });
  const doc = JSON.parse(text);
  expect(doc.outbounds[0]).toEqual({ tag: "direct", protocol: "freedom" });
  expect(doc.outbounds[2]).toEqual({ tag: "starssh-direct:a", protocol: "freedom", settings: { [field]: [rule] } });
  expect(doc.routing.rules).toMatchObject([{ outboundTag: "starssh-direct:a" }, { outboundTag: "direct" }]);
  expect(encode(decode(text)!)).toBe(text);
  expect(describeChanges(original, text).join(" ")).toContain("192.0.2.1:22");
  expect(describeChanges(text, original).join(" ")).toContain("移除");
  const blocked = encode({ inbounds: [{ ...row, exit: "block" }, second] });
  expect(JSON.parse(blocked).routing.rules[0].outboundTag).toBe("block");
  expect(encode(decode(blocked)!)).toBe(blocked);
  for (const patch of [{ network: "udp" }, { ip: ["0.0.0.0/0"] }, { action: "block" }, { port: 0 }, { ip: [target.ip, "::1"] }]) {
    doc.outbounds[2].settings[field] = [{ ...rule, ...patch }];
    expect(decode(JSON.stringify(doc))).toBeUndefined();
  }
});

it("allows only one literal IP and one TCP port per exception", () => {
  expect(tcpTarget(" 2001:0db8::1 ", 65535)).toEqual({ ip: "2001:db8::1", port: 65535 });
  for (const ip of ["", "::", "0.0.0.0", "192.0.2.1/24", "host.test", "127.1", "1.2.3.456", "*"]) {
    expect(tcpTarget(ip, 22)).toBeUndefined();
  }
  for (const port of [0, -1, 1.2, NaN, 65536]) expect(tcpTarget("127.0.0.1", port)).toBeUndefined();
});

it("warns on manual filters without repeating rules, tags or addresses, even without inbounds", () => {
  const row = { tag: "private-name", protocol: "freedom", settings: { firewall: filters } };
  const text = JSON.stringify({ outbounds: [row, row] });
  for (const review of [true, false]) {
    const messages = configWarnings(text, { ...live, review });
    expect(messages).toEqual([expect.stringContaining("SSH")]);
    expect(messages[0]).not.toMatch(/192\.0\.2|private-name/);
  }
  const doc = JSON.parse(encode({ inbounds: [first] }));
  doc.outbounds[0].settings = row.settings;
  expect(decode(JSON.stringify(doc))).toBeUndefined();
  expect(configWarnings("{}", { original: text, review: true })[0]).toContain("移除");
  expect(configWarnings(custom({ firewall: filters }, "direct"), live)).toHaveLength(1);
  for (const text of ["{", "null", '{"outbounds":[null,{}]}', custom({ firewall: [] }), custom({ firewall: filters }, "socks")]) {
    expect(configWarnings(text, live)).toEqual([]);
  }
});

it("distinguishes the rule field priorities of both catalog releases", () => {
  const old = { ...live, version: "26.11.9" };
  const mixed = custom({ firewall: [], finalRules: filters });
  expect(configWarnings(mixed, old).join(" ")).toContain("SSH");
  expect(configWarnings(mixed, live).join(" ")).not.toContain("SSH");
  const modernOnly = custom({ firewall: filters, finalRules: [] });
  expect(configWarnings(modernOnly, old).join(" ")).not.toContain("SSH");
  expect(configWarnings(modernOnly, live).join(" ")).toContain("SSH");
  expect(configWarnings(custom({ firewall: [rule] }), old).join(" ")).toContain("不读取");
  expect(configWarnings(custom({ finalRules: filters }), live).join(" ")).toContain("SSH");
});

it("explains real block logs without exposing the logged destination or inferring a block from a timeout", () => {
  for (const name of ["firewall rule", "finalrule"]) {
    const warning = logWarning("proxy/freedom: target blocked by a " + name + ": tcp:192.0.2.1:22");
    expect(warning).toContain("内建规则");
    expect(warning).not.toContain("192.0.2.1");
  }
  expect(logWarning("timeout")).toBeUndefined();
});
