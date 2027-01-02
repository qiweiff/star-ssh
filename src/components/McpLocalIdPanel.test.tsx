import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isValidElement, type ReactNode } from "react";
import { hookDriver } from "../test/hookDriver";
import { McpLocalIdPanel } from "./McpLocalIdPanel";
import { McpApprovalResource } from "./McpApprovalResource";

const ipc = vi.hoisted(() => ({
  invoke: vi.fn(), copy: vi.fn(), message: { error: vi.fn(), success: vi.fn() },
}));
vi.mock("react", async original => {
  const { react } = (await import("../test/hookDriver")).hookDriver;
  return { ...await original<typeof import("react")>(), ...react, useLayoutEffect: react.useEffect };
});
vi.mock("antd", async original => ({
  ...await original<typeof import("antd")>(), App: { useApp: () => ({ message: ipc.message }) },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke }));
vi.mock("../utils/workspaceActivity", () => ({ useWorkspaceActive: () => true }));
vi.mock("../utils/tabScopedModal", () => ({ ScopedModal: "modal" }));
vi.mock("../utils/clipboard", () => ({ copyTextToClipboard: ipc.copy }));

beforeEach(() => vi.stubGlobal("window", new EventTarget()));
afterEach(() => { hookDriver.reset(); vi.resetAllMocks(); vi.unstubAllGlobals(); });

type Props = {
  children?: ReactNode;
  "aria-label"?: string;
  checked?: boolean;
  open?: boolean;
  disabled?: boolean;
  options?: { label: string; value: string }[];
  onClick?: () => void;
  onChange?: (value?: string | boolean) => void;
  onOk?: () => void;
};
function* elements(node: ReactNode): Generator<Props> {
  if (Array.isArray(node)) {
    for (const child of node) yield* elements(child);
  } else if (isValidElement<Props>(node)) {
    yield node.props;
    yield* elements(node.props.children);
  }
}

const render = (refreshKey = 0) => [...elements(hookDriver.render(() => McpLocalIdPanel({ active: true, refreshKey })))];
const control = (name: string) => render().find(p => p["aria-label"] === name || (p.onClick && p.children === name))!;
const modal = () => render().find(p => !!p.onOk)!;
const item = { id: "starssh-local-example", revision: "r1", enabled: true, scopes: ["connections"] };

it("creates a local ID only by explicit scope choice and guards against duplicate and stale mutations", async () => {
  ipc.invoke.mockResolvedValueOnce({ profile: "A", item: null }).mockResolvedValueOnce(item);
  render();
  await vi.waitFor(() => expect(control("连接与分组").disabled).toBe(false));
  expect(render().filter(p => p.onChange)).toHaveLength(7);
  expect(render().filter(p => p.onChange).every(p => !p.checked)).toBe(true);
  expect(control("生成并启用 ID").disabled).toBe(true);
  control("连接与分组").onChange!(true);
  const submit = control("生成并启用 ID");
  expect(submit.disabled).toBe(false);
  submit.onClick!();
  submit.onClick!();
  expect(ipc.invoke.mock.calls).toEqual([
    ["get_local_mcp_id"],
    ["set_local_mcp_id", { profile: "A", expected: null, request: { enabled: true, scopes: ["connections"] } }],
  ]);
  await vi.waitFor(() => expect(control("启用本机 ID")?.checked).toBe(true));
  control("复制 ID").onClick!();
  expect(ipc.copy).toHaveBeenCalledWith(item.id);
  control("密钥库").onChange!(true);
  const paused = { ...item, revision: "r2", enabled: false };
  ipc.invoke.mockResolvedValueOnce(paused);
  control("启用本机 ID").onChange!(false);
  expect(ipc.invoke).toHaveBeenLastCalledWith("set_local_mcp_id", {
    profile: "A", expected: item, request: { enabled: false, scopes: item.scopes },
  });
  await vi.waitFor(() => expect(control("启用本机 ID").checked).toBe(false));
  expect(control("启用本机 ID").disabled).toBe(true);
  expect(control("密钥库").checked).toBe(true);
  const edited = { ...paused, revision: "r3", scopes: ["connections", "keys"] };
  ipc.invoke.mockResolvedValueOnce(edited);
  control("保存权限").onClick!();
  expect(ipc.invoke).toHaveBeenLastCalledWith("set_local_mcp_id", {
    profile: "A", expected: paused, request: { enabled: false, scopes: edited.scopes },
  });
  await vi.waitFor(() => expect(control("启用本机 ID").disabled).toBe(false));
  control("删除").onClick!();
  expect(modal().open).toBe(true);
  expect(ipc.invoke).toHaveBeenCalledTimes(4);
  ipc.invoke.mockResolvedValueOnce(null);
  modal().onOk!();
  expect(ipc.invoke).toHaveBeenLastCalledWith("set_local_mcp_id", {
    profile: "A", expected: edited, request: null,
  });
  await vi.waitFor(() => expect(control("生成并启用 ID")?.disabled).toBe(true));
  expect(control("连接与分组").checked).toBe(false);
});

it("drops unsaved scopes and pending deletion after an external profile change", async () => {
  ipc.invoke.mockResolvedValueOnce({ profile: "A", item }).mockResolvedValueOnce({ profile: "B", item: null });
  render();
  await vi.waitFor(() => expect(control("启用本机 ID")?.checked).toBe(true));
  control("密钥库").onChange!(true);
  control("删除").onClick!();
  expect(modal().open).toBe(true);
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(modal().open).toBe(false));
  expect(control("密钥库").checked).toBe(false);
  expect(control("生成并启用 ID").disabled).toBe(true);
});

it("refreshes once after a pending write if a sync event or focus change occurred", async () => {
  let complete!: (value: typeof item) => void;
  ipc.invoke.mockResolvedValueOnce({ profile: "A", item: null })
    .mockReturnValueOnce(new Promise<typeof item>(resolve => { complete = resolve; }))
    .mockResolvedValueOnce({ profile: "B", item: null });
  render();
  await vi.waitFor(() => expect(control("连接与分组").disabled).toBe(false));
  control("连接与分组").onChange!(true);
  control("生成并启用 ID").onClick!();
  render(1);
  window.dispatchEvent(new Event("focus"));
  expect(ipc.invoke).toHaveBeenCalledTimes(2);
  complete(item);
  await vi.waitFor(() => expect(ipc.invoke).toHaveBeenCalledTimes(3));
  expect(ipc.invoke).toHaveBeenLastCalledWith("get_local_mcp_id");
  const controls = render(1);
  expect(controls.find(p => p["aria-label"] === "启用本机 ID")).toBeUndefined();
  expect(controls.find(p => p["aria-label"] === "连接与分组")?.checked).toBe(false);
});

it.each([
  { kind: "script", command: "management_script_choices", revision: "v2", shown: "echo demo",
    result: { revision: "v2", items: [{ id: "one", name: "demo", content: "echo demo" }] } },
  { kind: "key", command: "ssh_management_local_keys", revision: "", shown: "demo · SHA256:sample",
    result: { keys: [{ id: "one", name: "demo", fingerprint: "SHA256:sample" }], unreadable: 0 } },
  { kind: "ca", command: "site_certs_ca_list", revision: "", shown: "demo · 01:02",
    result: [{ id: "one", commonName: "demo", fingerprintSha256: "01:02" }] },
] as const)("requires an explicit local choice for $kind and passes only its ID and revision", async ({ kind, result, command, revision, shown }) => {
  ipc.invoke.mockResolvedValue(result);
  const onChange = vi.fn();
  const choices = () => [...elements(hookDriver.render(() => McpApprovalResource({ kind, onChange })))];
  const select = () => choices().find(p => p.options)!;
  await vi.waitFor(() => expect(select()?.options).toHaveLength(1));
  expect(ipc.invoke).toHaveBeenCalledWith(command);
  expect(onChange).not.toHaveBeenCalled();
  select().onChange!("one");
  expect(choices().some(p => p.children === shown)).toBe(true);
  expect(onChange).toHaveBeenCalledWith({ resourceId: "one", resourceRevision: revision });
  select().onChange!();
  expect(onChange).toHaveBeenLastCalledWith({});
  expect(choices().some(p => p.children === shown)).toBe(false);
});
