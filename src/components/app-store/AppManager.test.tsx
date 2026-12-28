import { isValidElement, type ReactNode } from "react";
import { Package } from "lucide-react";
import { afterEach, expect, it, vi } from "vitest";
import { hookDriver } from "../../test/hookDriver";
import type { ConnectionPayload } from "../../types";
import { AppManager } from "./AppManager";
import type { EditorProps, ServiceDefinition } from "./registry";
import type { ServiceStatus } from "./store";

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), success: vi.fn(), confirm: vi.fn() }));
vi.mock("react", async original => {
  const { react } = (await import("../../test/hookDriver")).hookDriver;
  return { ...await original<typeof import("react")>(), ...react, useLayoutEffect: react.useEffect };
});
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke }));
vi.mock("../../utils/workspaceActivity", () => ({ useWorkspaceActive: () => true }));
vi.mock("../../utils/tabScopedModal", () => ({ ScopedModal: "dialog", useScopedModal: () => ({ confirm: ipc.confirm }) }));
vi.mock("antd", () => ({
  App: { useApp: () => ({ message: ipc }) }, Button: "button", Space: "div", Tabs: "tabs", Switch: "switch",
  Tag: "span", Descriptions: "dl", Tooltip: "tooltip", Alert: "alert", Spin: "progress",
  Typography: { Title: "h4", Text: "span" }, Input: { TextArea: "textarea" },
}));

afterEach(() => { hookDriver.reset(); vi.resetAllMocks(); });

function find<P>(node: ReactNode, type: unknown, label?: string): P | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const result = find<P>(child, type, label);
      if (result) return result;
    }
  }
  if (!isValidElement<P & { children?: ReactNode; "aria-label"?: string }>(node)) return;
  if (node.type === type && (!label || node.props.children === label || node.props["aria-label"] === label)) return node.props;
  return find<P>(node.props.children, type, label);
}

// The shell must support other apps without knowing any Xray tab or field.
const DemoEditor = (_props: EditorProps) => null;
function fixture(service: boolean) {
  const connection = { host: "demo.test" } as ConnectionPayload;
  const app = { id: "tool-example" as const, name: "Demo", description: "Example", releases: [{ version: "1.0.0" }] };
  const entry: ServiceDefinition = {
    kind: service ? "service" : "tool", category: "Test", icon: Package,
    details: () => ({ source: "Demo", service: "", notice: "" }),
    editor: service ? { component: DemoEditor, describe: () => ["changed"], tabs: [{ key: "settings", label: "设置", icon: Package }] } : undefined,
  };
  const status: ServiceStatus = { state: service ? "running" : "stopped", version: "1.0.0",
    dir: "/srv/demo", arch: "amd64", configured: service, external: false, boot: false };
  const close = vi.fn();
  const refresh = vi.fn(async () => {});
  const render = (current = connection) => hookDriver.render(() => AppManager({ app, entry, connection: current, status, loading: false, refresh, close }));
  return {
    render, close, refresh, status, connection,
    editor: () => find<EditorProps>(render(), DemoEditor)!,
    click: (label: string) => find<{ onClick: () => void }>(render(), "button", label)!.onClick(),
    dialog: () => find<{ open: boolean; okText: string; onOk: () => void }>(render(), "dialog")!,
  };
}

it("keeps the original draft revision across terminals and permits refresh during a service transition", async () => {
  ipc.invoke.mockResolvedValue({ text: "{}", revision: "r1", state: "running" });
  const { editor, render, status, connection } = fixture(true);
  await vi.waitFor(() => expect(editor()?.page).toBe("settings"));
  editor().change('{"changed":true}');
  const second = find<EditorProps>(render({ ...connection }), DemoEditor);
  expect(second).toMatchObject({ dirty: true, text: '{"changed":true}' });
  expect(ipc.invoke).toHaveBeenCalledOnce();
  status.state = "stopping";
  expect(editor().locked).toBe(true);
  const button = find<{ disabled: boolean; "aria-label": string }>(render(), "button", "重新读取服务器状态和配置");
  expect(button?.disabled).toBe(false);
});

it("does not read config or offer service operations for a standalone binary", () => {
  const { render } = fixture(false);
  const page = render();
  expect(ipc.invoke).not.toHaveBeenCalled();
  expect(find(page, "switch")).toBeUndefined();
  expect(find(page, "tabs")).toBeUndefined();
  expect(find(page, "dl")).toBeDefined();
});

it("keeps a draft on validation failure and requires a second confirmation for the same revision", async () => {
  const initial = { text: "{}", revision: "r1", state: "running" };
  const text = '{"enabled":true}';
  ipc.invoke.mockResolvedValueOnce(initial).mockRejectedValueOnce(new Error("invalid")).mockResolvedValueOnce({ ok: true })
    .mockResolvedValueOnce({ ...initial, text, revision: "r2" });
  const { editor, click, dialog, close, refresh } = fixture(true);
  await vi.waitFor(() => expect(editor()?.page).toBe("settings"));
  editor().change(text);
  expect(editor().dirty).toBe(true);
  click("应用商店");
  expect(ipc.confirm).toHaveBeenCalledOnce();
  expect(close).not.toHaveBeenCalled();
  click("查看并应用");
  expect(dialog().open).toBe(true);
  dialog().onOk();
  await vi.waitFor(() => expect(editor().locked).toBe(false));
  expect(dialog().okText).toBe("校验草稿");
  expect(editor().text).toBe(text);
  dialog().onOk();
  await vi.waitFor(() => expect(dialog().okText).toBe("应用并重启"));
  expect(refresh).not.toHaveBeenCalled();
  dialog().onOk();
  await vi.waitFor(() => expect(editor().dirty).toBe(false));
  expect(dialog().open).toBe(false);
  expect(editor().text).toBe(text);
  expect(refresh).toHaveBeenCalledOnce();
  expect(ipc.invoke.mock.calls.map(([, args]) => args.action)).toEqual([
    { type: "read" }, { type: "validate", text, expected: "r1" },
    { type: "validate", text, expected: "r1" }, { type: "apply", text, expected: "r1" },
  ]);
});
