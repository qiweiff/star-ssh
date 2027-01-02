import { afterEach, expect, it, vi } from "vitest";
import { isValidElement, type ReactNode } from "react";
import { Button, Form, Table } from "antd";
import { hookDriver } from "../test/hookDriver";
import type { PortForwardEntry, PortForwardRule } from "../types";
import { McpForwardTag } from "./McpForwardTag";
import { PortForwardPanel } from "./PortForwardPanel";

const ipc = vi.hoisted(() => ({
  invoke: vi.fn(),
  form: { resetFields: vi.fn() },
  message: { error: vi.fn() },
  panel: { data: [] as PortForwardRule[], loaded: true, refresh: vi.fn() },
}));

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  ...(await import("../test/hookDriver")).hookDriver.react,
  useId: () => "port-forward-form",
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke }));
vi.mock("../hooks/usePanelData", () => ({
  usePanelData: () => ipc.panel,
}));
vi.mock("./PanelData", () => ({ PanelData: "panel-data" }));
vi.mock("antd", () => ({
  App: { useApp: () => ({ message: ipc.message }) },
  Button: "test-button", Input: "input", Select: "select",
  Space: "test-space", Table: "test-table", Tag: "test-tag", Typography: { Text: "span" },
  Form: Object.assign(() => null, {
    Item: "form-item", useForm: () => [ipc.form], useWatch: () => "local",
  }),
}));

afterEach(() => {
  hookDriver.reset();
  ipc.panel.data = [];
  vi.resetAllMocks();
});

function findProps(node: ReactNode, type: unknown, label?: string): Record<string, unknown> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const result = findProps(child, type, label);
      if (result) return result;
    }
  }
  if (!isValidElement<Record<string, unknown>>(node)) return;
  if (node.type === type && (label === undefined || label === (node.props["aria-label"] ?? node.props.children))) {
    return node.props;
  }
  return findProps(node.props.children as ReactNode, type, label);
}

function click(node: ReactNode, label: string) {
  (findProps(node, Button, label)!.onClick as () => void)();
}

const values: PortForwardEntry = {
  forwardType: "local", listenAddr: "18082", targetAddr: "10.0.0.1:2017",
};
const rule: PortForwardRule = { ...values, id: "saved-rule", enabled: true };
const render = () => hookDriver.render(() => PortForwardPanel({ sessionId: "session" }));
const table = () => findProps(render(), Table)!;

function rowCell(row: PortForwardRule, key: "actions" | "forwardType") {
  const columns = table().columns as {
    key?: string;
    dataIndex?: string;
    render: (value: unknown, record: PortForwardRule) => ReactNode;
  }[];
  return columns.find(column => (column.key ?? column.dataIndex) === key)!.render(
    key === "actions" ? undefined : row.forwardType, row,
  );
}

const rowActions = (row: PortForwardRule) => rowCell(row, "actions");

it("identifies active MCP forwards without blocking the user's stop and delete actions", () => {
  for (const forwardType of ["local", "remote"] as const) {
    const managed = { ...rule, forwardType, mcpManaged: true };
    expect(findProps(rowCell(managed, "forwardType"), McpForwardTag)).toBeDefined();
    expect(findProps(rowActions(managed), Button, "停用")?.disabled).toBe(false);
    expect(findProps(rowActions(managed), Button, "删除")?.disabled).toBe(false);
    expect(findProps(rowCell({ ...managed, enabled: false }, "forwardType"), McpForwardTag)).toBeUndefined();
  }
  expect(findProps(rowCell(rule, "forwardType"), McpForwardTag)).toBeUndefined();
});

it("refreshes saved rules after opening, closing and deleting a forward", async () => {
  ipc.panel.data = [rule];
  expect(findProps(render(), Button, "历史记录")).toBeUndefined();

  ipc.panel.refresh.mockImplementationOnce(async () => { ipc.panel.data = [{ ...rule, enabled: false }]; });
  click(rowActions(rule), "停用");
  expect(ipc.invoke).toHaveBeenLastCalledWith("set_ssh_port_forward_enabled", {
    sessionId: "session", id: rule.id, enabled: false,
  });
  await vi.waitFor(() => expect(table().dataSource).toEqual([{ ...rule, enabled: false }]));
  expect(findProps(rowActions(ipc.panel.data[0]), Button, "启用")?.disabled).toBe(false);

  ipc.panel.refresh.mockImplementationOnce(async () => { ipc.panel.data = [rule]; });
  click(rowActions(ipc.panel.data[0]), "启用");
  expect(ipc.invoke).toHaveBeenLastCalledWith("set_ssh_port_forward_enabled", {
    sessionId: "session", id: rule.id, enabled: true,
  });
  await vi.waitFor(() => expect(table().dataSource).toEqual([rule]));

  ipc.panel.refresh.mockImplementationOnce(async () => { ipc.panel.data = []; });
  click(rowActions(rule), "删除");
  expect(ipc.invoke).toHaveBeenLastCalledWith("delete_ssh_port_forward", {
    sessionId: "session", id: rule.id,
  });
  await vi.waitFor(() => expect(table().dataSource).toEqual([]));
});

it("keeps the form open on failure and closes it after adding and enabling a rule", async () => {
  ipc.invoke.mockRejectedValueOnce("Port already in use");
  click(render(), "添加");
  const submit = () => (findProps(render(), Form)!.onFinish as (entry: PortForwardEntry) => void)(values);
  submit();
  await vi.waitFor(() => expect(ipc.message.error).toHaveBeenCalledWith("Port already in use"));
  expect(table().dataSource).toEqual([]);
  expect(findProps(render(), Form)).toBeDefined();

  ipc.panel.refresh.mockImplementationOnce(async () => { ipc.panel.data = [rule]; });
  submit();
  expect(ipc.invoke).toHaveBeenLastCalledWith("create_ssh_port_forward", {
    sessionId: "session", request: values,
  });
  await vi.waitFor(() => expect(findProps(render(), Form)).toBeUndefined());
  expect(table().dataSource).toEqual([rule]);
});
