import { isValidElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { selectLanguage, tr } from "../../../../i18n";
import { hookDriver } from "../../../../test/hookDriver";
import type { ConnectionPayload } from "../../../../types";
import { InboundForm } from "./InboundForm";
import { decode, encode, newInbound, newUser, type Inbound } from "./model";
import { newReality } from "./reality";
import { XrayEditor } from "./XrayEditor";
import { TcpTargets } from "./TcpTargets";

vi.mock("react", async original => ({
  ...await original<typeof import("react")>(), ...(await import("../../../../test/hookDriver")).hookDriver.react,
}));
const confirm = vi.hoisted(() => vi.fn());
vi.mock("../../../../utils/tabScopedModal", () => ({ ScopedModal: "dialog", useScopedModal: () => ({ confirm }) }));
vi.mock("../../../../hooks/usePanelData", () => ({
  usePanelData: () => ({ data: [{ name: "cert", hosts: ["test.example.org"] }] }),
}));
vi.mock("antd", () => ({
  App: { useApp: () => ({}) }, Form: Object.assign(() => null, { Item: "label" }),
  Alert: "alert", AutoComplete: "input", Button: "button", Empty: "empty", Input: "input", Select: "select", Space: "div",
  Segmented: "segmented", Switch: "switch", Tooltip: "span", Typography: { Text: "span" },
}));

afterEach(() => hookDriver.reset());

const connection = { host: "ssh.example.org" } as ConnectionPayload;
function inbound(tag: string, port: number): Inbound {
  return { ...newInbound([]), tag, port, listen: "0.0.0.0", users: [newUser(tag, "vless")] };
}

type Control = { children?: ReactNode; "aria-label"?: string; description?: string; title?: string; disabled?: boolean; qr?: boolean; value?: unknown;
  onClick: () => void; onChange: (value: string | number | { target: { value: string } }) => void };
function find(node: ReactNode, match: (props: Control) => boolean): Control | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const result = find(child, match);
      if (result) return result;
    }
  }
  if (!isValidElement<Control>(node)) return;
  return match(node.props) ? node.props : find(node.props.children, match);
}

it.each(["26.11.9", "26.12.22"])("only adds a specific TCP exception on manual confirmation in %s", version => {
  let row = inbound("test", 8443);
  const save = vi.fn((next: Inbound) => { row = next; });
  const render = () => hookDriver.render(() => TcpTargets({ row, version, locked: false, save }));
  const pick = (label: string) => find(render(), p => p["aria-label"] === label)!;
  pick("为 test 放行目标").onClick();
  const submit = () => (render().props.children[1]).props.onOk();
  submit();
  expect(save).not.toHaveBeenCalled();
  pick("目标 IP").onChange({ target: { value: "127.0.0.1" } });
  submit();
  expect(save).toHaveBeenCalledOnce();
  const field = version === "26.11.9" ? "finalRules" : "firewall";
  expect(JSON.parse(encode({ inbounds: [row] })).outbounds[2].settings[field]).toEqual([
    { action: "allow", network: "tcp", ip: ["127.0.0.1"], port: 22 },
  ]);
  pick("为 test 放行目标").onClick();
  pick("目标 IP").onChange({ target: { value: "127.0.0.1" } });
  submit();
  expect(save).toHaveBeenCalledOnce();
  pick("移除 test 的放行目标 127.0.0.1:22").onClick();
  expect(encode({ inbounds: [row] })).not.toContain(field);
});

it("does not silently activate or extend unsupported rules after a downgrade", () => {
  const row = { ...inbound("test", 8443), tcpTargets: [{ ip: "127.0.0.1", port: 22 }] };
  const save = vi.fn();
  const view = hookDriver.render(() => TcpTargets({ row, version: "26.11.9", locked: false, save }));
  expect(find(view, p => p["aria-label"] === "为 test 放行目标")).toBeUndefined();
  expect(save).not.toHaveBeenCalled();
});

it("closes sharing on refresh even when switching inbounds and returning to the same one", () => {
  const text = encode({ inbounds: [inbound("A", 8443), inbound("B", 9443)] });
  let locked = false;
  const render = () => hookDriver.render(() => XrayEditor({
    connection, text, dirty: false, locked, page: "inbounds", change: vi.fn(), navigate: vi.fn(), openJSON: vi.fn(),
  }));
  const control = (label: string) => find(render(), props => props["aria-label"] === label || props.children === label)!;
  const qr = () => find(render(), props => props.qr === true);
  control("A 的二维码").onClick();
  expect(qr()).toBeDefined();
  locked = true;
  control("选择入站").onChange(1);
  locked = false;
  expect(qr()).toBeUndefined();
  control("选择入站").onChange(0);
  expect(qr()).toBeUndefined();
  control("编辑入站").onClick();
  locked = true;
  expect(find(render(), props => "save" in props)).toBeDefined();
});

it("confirms removal of the last user and keeps the empty inbound editable", () => {
  const row = inbound("A", 8443);
  let text = encode({ inbounds: [row] });
  let locked = true;
  const render = () => hookDriver.render(() => XrayEditor({
    connection, text, dirty: false, locked, page: "inbounds", change: next => { text = next; }, navigate: vi.fn(), openJSON: vi.fn(),
  }));
  const remove = () => find(render(), p => p["aria-label"] === "移除用户 A")!;
  expect(remove().disabled).toBe(true);
  locked = false;
  expect(remove().disabled).toBe(false);
  remove().onClick();
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining("仍会监听") }));
  expect(decode(text)?.inbounds[0].users).toHaveLength(1);
  confirm.mock.calls[0][0].onOk();
  expect(decode(text)?.inbounds[0]).toEqual({ ...row, users: [] });
  expect(find(render(), p => p.description === "暂无用户")).toBeDefined();
  expect(find(render(), p => p.children === "添加用户")?.disabled).toBe(false);
});

it("can create an inbound without naming it or provisioning a first user", () => {
  const save = vi.fn();
  const render = () => hookDriver.render(() => InboundForm({ connection, rows: [], index: -1, locked: false, close: vi.fn(), save }));
  render().props.onOk();
  expect(save.mock.calls[0][0]).toMatchObject({ tag: "vless-8443", users: [], listen: "127.0.0.1" });
  find(render(), p => p["aria-label"] === "协议")!.onChange("socks");
  render().props.onOk();
  expect(JSON.parse(encode({ inbounds: save.mock.calls[1] })).inbounds[0].settings).toEqual({ auth: "password", accounts: [] });
  find(render(), p => p["aria-label"] === "SOCKS 认证")!.onChange("noauth");
  expect(find(render(), p => !!p.title?.includes("未启用认证"))).toBeDefined();
  render().props.onOk();
  expect(save.mock.calls[2][0].anonymous).toBe(true);
});

it.each([{ listen: "/tmp/service.sock", port: 0 }, { listen: "127.0.0.1", port: "8081-8083" }])(
  "lets users inspect credentials without a share link for $listen", listener => {
    const text = encode({ inbounds: [{ ...inbound("test", 8443), ...listener }] });
    const render = () => hookDriver.render(() => XrayEditor({
      connection, text, dirty: false, locked: false, page: "inbounds", change: vi.fn(), navigate: vi.fn(), openJSON: vi.fn(),
    }));
    const button = find(render(), props => props["aria-label"] === "test 的连接参数")!;
    expect(button.disabled).toBe(false);
    button.onClick();
    expect(find(render(), props => props.qr === false)).toBeDefined();
  });

it("preserves an explicit Vision choice across changes of transport security", () => {
  const row = { ...inbound("A", 8443), vision: true as const, cert: "cert", host: "test.example.org" };
  const save = vi.fn();
  const render = () => hookDriver.render(() => InboundForm({ connection, rows: [row], index: 0, locked: false, close: vi.fn(), save }));
  const select = (value: string) => find(render(), props => props["aria-label"] === "传输安全")!.onChange(value);
  select("none");
  expect(find(render(), p => !!p.title?.includes("Vision"))).toBeDefined();
  select("tls");
  render().props.onOk();
  expect(save.mock.calls[0][0]).toEqual(row);
});

it("warns without blocking mismatched certificate domains or a changed protocol", () => {
  const row = { ...inbound("A", 8443), cert: "cert", host: "other.example.org" };
  const save = vi.fn();
  const render = () => hookDriver.render(() => InboundForm({ connection, rows: [row], index: 0, locked: false, close: vi.fn(), save }));
  const protocol = find(render(), p => p["aria-label"] === "协议")!;
  expect(protocol.disabled).toBeFalsy();
  protocol.onChange("trojan");
  expect(find(render(), p => !!p.title?.includes("与证书不匹配"))).toBeDefined();
  render().props.onOk();
  expect(save.mock.calls[0][0]).toMatchObject({ ...row, protocol: "trojan" });
});

it("preserves the WebSocket path when trying REALITY, then strips inactive settings on save", () => {
  const row = { ...inbound("A", 8443), path: "/custom", cert: "cert", host: "test.example.org" };
  const save = vi.fn();
  const render = () => hookDriver.render(() => InboundForm({ connection, rows: [row], index: 0, locked: false, close: vi.fn(), save }));
  const select = (label: string, value: string) => find(render(), props => props["aria-label"] === label)!.onChange(value);
  expect(find(render(), p => p["aria-label"] === "配置方式")?.disabled).toBe(true);
  select("配置方式", "cloudflare");
  expect(find(render(), p => p["aria-label"] === "传输安全")?.value).toBe("tls");
  select("传输方式", "tcp");
  select("传输安全", "reality");
  select("传输安全", "tls");
  select("传输方式", "ws");
  render().props.onOk();
  expect(save.mock.calls[0][0]).toEqual(row);
  select("传输方式", "tcp");
  select("传输安全", "none");
  render().props.onOk();
  expect(save.mock.calls[1][0]).toMatchObject({ cert: "", path: "", host: "", reality: undefined, vision: undefined });
});

it("retranslates inbound validation after a language change and preserves the exact username", () => {
  const row = inbound("demo", 8443);
  row.users = [{ name: "删除 {0}", secret: "" }];
  const save = vi.fn();
  const render = () => hookDriver.render(() => InboundForm({ connection, rows: [row], index: 0, locked: false, close: vi.fn(), save }));
  vi.stubGlobal("requestAnimationFrame", vi.fn());
  try {
    render().props.onOk();
    for (const locale of ["zh-CN", "en", "ru", "ja"] as const) {
      selectLanguage(locale);
      const expected = tr("{0} 的用户 ID 不能为空。请先移除空密码用户「{1}」，切换协议后再添加。", "VLESS", "删除 {0}");
      expect(find(render(), p => p.title === expected)).toBeDefined();
    }
    expect(save).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    selectLanguage("system");
  }
});

function presetForm(row?: Inbound) {
  const save = vi.fn();
  const render = () => hookDriver.render(() => InboundForm({
    connection, rows: row ? [row] : [], index: row ? 0 : -1, locked: false, close: vi.fn(), save,
  }));
  const control = (label: string) => find(render(), p => p["aria-label"] === label)!;
  const submit = (): Inbound => {
    save.mockClear();
    render().props.onOk();
    expect(save).toHaveBeenCalledOnce();
    return save.mock.calls[0][0];
  };
  return { control, submit };
}

it("only presets REALITY target and SNI, then restores all custom names without resetting other edits", () => {
  const reality = { ...newReality(), target: "127.0.0.1:443", serverNames: ["a.example.org", "b.example.org"], shortIds: ["ab", "cd"] };
  const row = { ...inbound("A", 10443), reality };
  const { control, submit } = presetForm(row);
  control("配置方式").onChange("cloudflare");
  const preset = submit();
  expect(preset).toEqual({ ...row, reality: { ...reality, target: "104.16.124.96:443", serverNames: ["www.cloudflare.com"] } });
  control("监听端口").onChange({ target: { value: "2443" } });
  control("配置方式").onChange("custom");
  expect(submit()).toEqual({ ...row, port: 2443 });
  expect(reality.serverNames).toEqual(["a.example.org", "b.example.org"]);
});

it("restores TLS and its certificate, reuses generated credentials and recognizes saved presets", () => {
  const row = { ...inbound("A", 8443), cert: "cert", host: "test.example.org" };
  const { control, submit } = presetForm(row);
  control("配置方式").onChange("cloudflare");
  expect(control("传输安全").value).toBe("reality");
  const preset = submit();
  expect(preset.cert).toBe("");
  expect(preset.host).toBe("");
  expect(preset.vision).toBeUndefined();
  expect(preset.reality?.privateKey).toHaveLength(43);
  control("配置方式").onChange("custom");
  expect(submit()).toEqual(row);
  control("配置方式").onChange("cloudflare");
  expect(submit()).toEqual(preset);
  hookDriver.reset();
  expect(presetForm(decode(encode({ inbounds: [preset] }))!.inbounds[0]).control("配置方式").value).toBe("cloudflare");
});

it("lets a new inbound customize preset values without changing the preset or its credentials", () => {
  const { control, submit } = presetForm();
  control("配置方式").onChange("cloudflare");
  const preset = submit();
  expect(preset).toMatchObject({ listen: "127.0.0.1", port: 8443, users: [] });
  control("服务器名称（SNI）").onChange({ target: { value: "example.org，alt.example.org" } });
  expect(control("配置方式").value).toBe("custom");
  expect(control("目标地址").value).toBe("104.16.124.96:443");
  control("目标地址").onChange({ target: { value: "example.org" } });
  control("配置方式").onChange("cloudflare");
  expect(submit()).toEqual(preset);
  control("配置方式").onChange("custom");
  expect(submit().reality).toEqual({ ...preset.reality, target: "example.org:443", serverNames: ["example.org", "alt.example.org"] });
});
