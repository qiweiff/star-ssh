import { isValidElement, type ReactNode } from "react";
import { Package } from "lucide-react";
import { afterEach, expect, it, vi } from "vitest";
import { selectLanguage, tr } from "../../i18n";
import { hookDriver } from "../../test/hookDriver";
import type { ConnectionPayload } from "../../types";
import { AppManager } from "./AppManager";
import { configWarnings } from "./apps/xray/warnings";
import { ServiceControls } from "./ServiceControls";
import type { EditorProps, AppDefinition } from "./registry";
import type { PackageStatus } from "./store";

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), success: vi.fn(), confirm: vi.fn() }));
const guards = vi.hoisted(() => new Set<{ busy: boolean }>());
vi.mock("react", async original => {
  const { react } = (await import("../../test/hookDriver")).hookDriver;
  return { ...await original<typeof import("react")>(), ...react, useLayoutEffect: react.useEffect, useContext: () => ({ guards }) };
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
  if (!isValidElement<P & { children?: ReactNode; "aria-label"?: string; type?: string }>(node)) return;
  if (node.type === type && (!label || node.props.children === label || node.props["aria-label"] === label ||
    (type === "alert" && node.props.type === label))) return node.props;
  return find<P>(node.props.children, type, label);
}

// The shell must support other apps without knowing any Xray tab or field.
const DemoEditor = (_props: EditorProps) => null;
function fixture(service: boolean, multi = false) {
  const connection = { host: "demo.test" } as ConnectionPayload;
  const app = { id: multi ? "frp" as const : service ? "xray" as const : "tool-example" as const, name: "Demo", description: "Example", releases: [{ version: "1.0.0" }] };
  const entry: AppDefinition = {
    kind: service ? "service" : "tool", category: "Test", icon: Package,
    details: () => ({ source: "Demo", service: "", notice: "" }),
    editor: service ? { component: DemoEditor, describe: () => ["changed"], tabs: [{ key: "settings", label: "设置", icon: Package }] } : undefined,
  };
  const status: PackageStatus = { state: service ? "running" : "stopped", version: "1.0.0",
    dir: "/srv/demo", arch: "amd64", external: false,
    services: multi ? {
      frps: { configured: true, boot: true, state: "running" },
      frpc: { configured: true, boot: false, state: "stopped" },
    } : service ? { xray: { configured: true, boot: false, state: "running" } } : {} };
  const close = vi.fn();
  const refresh = vi.fn(async () => {});
  const render = (current = connection) => hookDriver.render(() => AppManager({ app, entry, connection: current, status, loading: false, refresh, close }));
  return {
    render, close, refresh, status, connection, entry,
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
  status.state = status.services.xray.state = "stopping";
  expect(editor().locked).toBe(true);
  const button = find<{ disabled: boolean; "aria-label": string }>(render(), "button", "重新读取服务器状态和配置");
  expect(button?.disabled).toBe(false);
});

it("does not read config or offer service operations for a standalone binary", () => {
  const { render } = fixture(false);
  const page = render();
  expect(ipc.invoke).not.toHaveBeenCalled();
  expect(find(page, ServiceControls)).toBeUndefined();
  expect(find(page, "tabs")).toBeUndefined();
  expect(find(page, "dl")).toBeDefined();
});

it("retranslates a validation failure without dropping the draft or retrying", async () => {
  const text = '{"name":"删除 {0}"}';
  const blocked = "管理商店应用需要 root 权限";
  ipc.invoke.mockResolvedValueOnce({ text: "{}", revision: "r1", state: "running" }).mockRejectedValueOnce(new Error(blocked));
  const { editor, click, dialog, render } = fixture(true);
  await vi.waitFor(() => expect(editor()?.page).toBe("settings"));
  editor().change(text);
  click("查看并应用");
  dialog().onOk();
  const alert = () => find<{ title: string }>(render(), "alert", "error")?.title;
  await vi.waitFor(() => expect(alert()).toBe(blocked));
  try {
    for (const locale of ["ru", "en", "ja"] as const) {
      selectLanguage(locale);
      expect(alert()).toBe(tr(blocked));
      expect(alert()).not.toBe(blocked);
      expect(editor().text).toBe(text);
      expect(dialog().open).toBe(true);
    }
    expect(ipc.invoke).toHaveBeenCalledTimes(2);
  } finally { selectLanguage("system"); }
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
  expect([...guards]).toEqual([{ busy: false }]);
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
  expect(guards.size).toBe(0);
  expect(dialog().open).toBe(false);
  expect(editor().text).toBe(text);
  expect(refresh).toHaveBeenCalledOnce();
  expect(ipc.invoke.mock.calls.map(([, args]) => args.action)).toEqual([
    { type: "read" }, { type: "validate", text, expected: "r1" },
    { type: "validate", text, expected: "r1" }, { type: "apply", text, expected: "r1" },
  ]);
});

it("shows the same outbound warning during import and review and applies the original text unchanged", async () => {
  const initial = { text: "{}", revision: "r1", state: "running" };
  const text = ' { "outbounds": [{"protocol":"freedom","settings":{"firewall":[{"action":"block"}]}}] }\n';
  ipc.invoke.mockResolvedValueOnce(initial).mockResolvedValueOnce({ ok: true })
    .mockResolvedValueOnce({ ...initial, text, revision: "r2" });
  const { entry, render, editor, click, dialog } = fixture(true);
  entry.editor!.warnings = configWarnings;
  const warning = () => {
    const alert = find<{ type: string; title: string }>(render(), "alert");
    return alert?.type === "warning" ? alert.title : undefined;
  };
  await vi.waitFor(() => expect(editor()?.page).toBe("settings"));
  expect(warning()).toBeUndefined();
  editor().openJSON();
  find<{ onChange: (event: unknown) => void }>(render(), "input")!.onChange({
    target: { files: [{ size: text.length, text: async () => text }] },
  });
  await vi.waitFor(() => expect(warning()).toContain("防火墙"));
  expect(find<{ value: string }>(render(), "textarea")?.value).toBe(text);
  find<{ onChange: (page: string) => void }>(render(), "tabs")!.onChange("settings");
  expect(warning()).toContain("防火墙");
  click("查看并应用");
  expect(warning()).toContain("防火墙");
  dialog().onOk();
  await vi.waitFor(() => expect(dialog().okText).toBe("应用并重启"));
  dialog().onOk();
  await vi.waitFor(() => expect(editor().dirty).toBe(false));
  expect(ipc.invoke.mock.calls.map(([, args]) => args.action)).toEqual([
    { type: "read" }, { type: "validate", text, expected: "r1" }, { type: "apply", text, expected: "r1" },
  ]);
  editor().change("{}");
  expect(warning()).toBeUndefined();
});

it("isolates late reads, revisions and actions between sibling services", async () => {
  let finishServer!: (data: unknown) => void;
  const slow = new Promise(resolve => { finishServer = resolve; });
  ipc.invoke.mockReturnValueOnce(slow)
    .mockResolvedValueOnce({ text: '{"client":true}', revision: "client", state: "stopped" })
    .mockResolvedValueOnce({ ok: true });
  const { render, editor, click, dialog } = fixture(true, true);
  const select = (id: string) => find<{ onChange: (key: string) => void }>(render(), "tabs")!.onChange(id);
  select("frpc");
  await vi.waitFor(() => expect(editor()?.text).toBe('{"client":true}'));
  finishServer({ text: '{"server":true}', revision: "server", state: "running" });
  await slow;
  expect(editor().text).toBe('{"client":true}');
  // A stopped client never permits uninstalling its running sibling.
  expect(find<{ disabled: boolean }>(render(), "button", "卸载")!.disabled).toBe(true);
  editor().change('{"client":false}');
  select("frps");
  expect(ipc.confirm).toHaveBeenCalledOnce();
  expect(editor().dirty).toBe(true);
  click("查看并应用");
  dialog().onOk();
  await vi.waitFor(() => expect(dialog().okText).toBe("应用配置"));
  expect(ipc.invoke.mock.calls.map(([, { id, service, action }]) => [id, service, action])).toEqual([
    ["frp", "frps", { type: "read" }],
    ["frp", "frpc", { type: "read" }],
    ["frp", "frpc", { type: "validate", expected: "client", text: '{"client":false}' }],
  ]);
});

it("targets the whole package on uninstall and never sends a service name", async () => {
  ipc.invoke.mockResolvedValueOnce({ text: "{}", revision: "r1", state: "stopped" })
    .mockResolvedValueOnce({ ok: true });
  const { editor, click, status, close } = fixture(true);
  status.state = status.services.xray.state = "stopped";
  await vi.waitFor(() => expect(editor()).toBeDefined());
  click("卸载");
  await ipc.confirm.mock.calls[0][0].onOk();
  const request = ipc.invoke.mock.calls[1][1];
  expect(request).toMatchObject({ id: "xray", action: { type: "uninstall" } });
  expect(request).not.toHaveProperty("service");
  expect(close).toHaveBeenCalledOnce();
});
