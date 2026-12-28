import { isValidElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { hookDriver } from "../../../../test/hookDriver";
import type { ConnectionPayload } from "../../../../types";
import { InboundForm } from "./InboundForm";
import { decode, encode, newInbound, newUser, type Inbound } from "./model";
import { XrayEditor } from "./XrayEditor";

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
  Switch: "switch", Tooltip: "span", Typography: { Text: "span" },
}));

afterEach(() => hookDriver.reset());

const connection = { host: "ssh.example.org" } as ConnectionPayload;
function inbound(tag: string, port: number): Inbound {
  return { ...newInbound([]), tag, port, listen: "0.0.0.0", users: [newUser(tag, "vless")] };
}

type Control = { children?: ReactNode; "aria-label"?: string; description?: string; title?: string; disabled?: boolean; qr?: boolean;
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
