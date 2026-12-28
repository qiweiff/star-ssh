import { isValidElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { hookDriver } from "../../../../test/hookDriver";
import type { ConnectionPayload } from "../../../../types";
import { InboundForm } from "./InboundForm";
import { encode, newInbound, newUser, type Inbound } from "./model";
import { XrayEditor } from "./XrayEditor";

vi.mock("react", async original => ({
  ...await original<typeof import("react")>(), ...(await import("../../../../test/hookDriver")).hookDriver.react,
}));
vi.mock("../../../../utils/tabScopedModal", () => ({ ScopedModal: "dialog", useScopedModal: () => ({}) }));
vi.mock("../../../../hooks/usePanelData", () => ({
  usePanelData: () => ({ data: [{ name: "cert", hosts: ["test.example.org"] }] }),
}));
vi.mock("antd", () => ({
  App: { useApp: () => ({}) }, Form: Object.assign(() => null, { Item: "label" }),
  Alert: "alert", Button: "button", Input: "input", InputNumber: "input", Select: "select", Space: "div",
  Switch: "switch", Tooltip: "span", Typography: { Text: "span" },
}));

afterEach(() => hookDriver.reset());

const connection = { host: "ssh.example.org" } as ConnectionPayload;
function inbound(tag: string, port: number): Inbound {
  return { ...newInbound([]), tag, port, listen: "0.0.0.0", users: [newUser(tag, "vless")] };
}

type Control = { children?: ReactNode; "aria-label"?: string; qr?: boolean; onClick: () => void; onChange: (value: string | number) => void };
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
