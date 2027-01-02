import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hookDriver } from "../test/hookDriver";
import { selectLanguage, tr } from "../i18n";
import type { AiConnectionIdRecord } from "../types";

const ipc = vi.hoisted(() => ({
  invoke: vi.fn(),
  ui: { message: { success: vi.fn(), error: vi.fn() }, modal: { confirm: vi.fn() } },
}));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  ...(await import("../test/hookDriver")).hookDriver.react,
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke }));
vi.mock("antd", () => ({ App: { useApp: () => ipc.ui } }));
import { useAiConnectionIds, type AiConnectionIdsController } from "./useAiConnectionIds";

let controller: AiConnectionIdsController;
const existing: AiConnectionIdRecord = {
  id: "starssh-0123456789ab", connectionId: "server-one", label: "server one", enabled: true, createdAt: 1,
};
const created: AiConnectionIdRecord = { ...existing, id: "starssh-abcdef012345", createdAt: 2 };

function render(active = true) {
  controller = hookDriver.render(() => useAiConnectionIds(active));
}

async function settle(active = true) {
  for (let i = 0; i < 4; i++) await Promise.resolve();
  render(active);
}

beforeEach(() => {
  hookDriver.reset();
  vi.clearAllMocks();
  ipc.invoke.mockReset();
  ipc.invoke.mockImplementation(async (command: string, args?: { enabled: boolean }) => {
    if (command === "list_ai_connection_ids") return [existing];
    if (command === "create_ai_connection_id") return created;
    if (command === "set_ai_connection_id_enabled") return { ...existing, enabled: args!.enabled };
    if (command === "delete_ai_connection_id") return;
    throw new Error(`Unexpected command ${command}`);
  });
});

afterEach(() => hookDriver.reset());

it("creates an ID for the selected server, exposes it in shared state and ignores duplicate clicks", async () => {
  render();
  await settle();
  const pending = controller.create("server-one", "deploy");
  await controller.create("server-one", "deploy");
  await pending;
  render();
  expect(ipc.invoke).toHaveBeenCalledWith("create_ai_connection_id", { connectionId: "server-one", label: "deploy", policy: { mode: "inspect", raw: false } });
  expect(ipc.invoke.mock.calls.filter(([command]) => command === "create_ai_connection_id")).toHaveLength(1);
  expect(controller.items).toEqual([created, existing]);
  expect(controller.creating).toBe(false);
});

it("creates a group ID and adds it to the shared list alongside server IDs", async () => {
  render();
  await settle();
  const group = { ...created, id: "starssh-group-112233445566", connectionId: "", group: "分组" };
  ipc.invoke.mockResolvedValueOnce(group);
  await controller.createGroup("分组", "共享");
  render();
  expect(ipc.invoke).toHaveBeenCalledWith("create_ai_group_id", { group: "分组", label: "共享", policy: { mode: "inspect", raw: false } });
  expect(controller.items).toEqual([group, existing]);
});

it("updates enabled state only after the backend succeeds and retains state on failure", async () => {
  render();
  await settle();
  ipc.invoke.mockRejectedValueOnce(new Error("write failed"));
  await controller.setEnabled(existing, false);
  render();
  expect(controller.items[0].enabled).toBe(true);
  expect(controller.busyIds.size).toBe(0);
  expect(ipc.ui.message.error).toHaveBeenCalledWith("write failed");
  await controller.setEnabled(existing, false);
  render();
  expect(controller.items[0].enabled).toBe(false);
});

it("requires confirmation to delete, keeps failed deletions visible and permits retry", async () => {
  render();
  await settle();
  controller.confirmDelete(existing);
  expect(ipc.invoke.mock.calls.filter(([command]) => command === "delete_ai_connection_id")).toHaveLength(0);
  const confirm = ipc.ui.modal.confirm.mock.calls[0][0];
  expect(confirm.okText).toBe("从所有设备删除");
  expect(confirm.content).toContain("下次同步");
  ipc.invoke.mockRejectedValueOnce(new Error("delete failed"));
  await expect(confirm.onOk()).rejects.toThrow("delete failed");
  render();
  expect(controller.items).toEqual([existing]);
  expect(controller.busyIds.size).toBe(0);
  await confirm.onOk();
  render();
  expect(controller.items).toEqual([]);
});

it.each([
  ["测试组", "测试组"],
  ["", "默认分组"],
  ["默认分组", "默认分组（自定义）"],
])("only grants local access to the synced group %j after approval", async (name, label) => {
  const group = { ...existing, id: "starssh-group-112233445566", connectionId: "", group: name, enabled: false };
  ipc.invoke.mockResolvedValueOnce([group]);
  render();
  await settle();
  controller.confirmEnable(group);
  expect(ipc.invoke).toHaveBeenCalledTimes(1);
  const confirm = ipc.ui.modal.confirm.mock.calls[0][0];
  expect(confirm.content).toContain(`「${label}」`);
  expect(confirm.content).not.toContain("已开启自动同意");
  ipc.invoke.mockResolvedValueOnce({ ...group, enabled: true });
  await confirm.onOk();
  render();
  expect(ipc.invoke).toHaveBeenLastCalledWith("set_ai_connection_id_enabled", {
    id: group.id, enabled: true, expected: { group: name },
  });
  expect(controller.items[0].enabled).toBe(true);
});

it("discloses saved auto-approval before re-enabling a group and verifies its policy", async () => {
  const management = { mode: "full" as const, raw: false, autoApprove: true, actions: [] };
  const group = { ...existing, id: "starssh-group-112233445566", connectionId: "", group: "", enabled: false, management };
  ipc.invoke.mockResolvedValueOnce([group]);
  render();
  await settle();
  controller.confirmEnable(group);
  expect(ipc.invoke).toHaveBeenCalledTimes(1);
  const confirm = ipc.ui.modal.confirm.mock.calls[0][0];
  expect(confirm.content).toContain("已开启自动同意");
  expect(confirm.content).toContain("禁止原始 SSH / SFTP");
  await confirm.onOk();
  expect(ipc.invoke).toHaveBeenLastCalledWith("set_ai_connection_id_enabled", {
    id: group.id, enabled: true, expected: { group: "", management },
  });
});

it("reports loading failures and prevents generation until retry succeeds", async () => {
  ipc.invoke.mockRejectedValueOnce(new Error("read failed"));
  render();
  await settle();
  expect(controller.error).toBe("read failed");
  await controller.create("server-one");
  expect(ipc.invoke).toHaveBeenCalledTimes(1);
  await controller.refresh();
  render();
  expect(controller.error).toBe("");
  expect(controller.items).toEqual([existing]);
});

it("translates an existing error on language change without retrying the request", async () => {
  ipc.invoke.mockRejectedValueOnce(new Error("MCP 连接 ID 与同步记录不符"));
  render();
  await settle();
  try {
    for (const language of ["ru", "en", "ja", "zh-CN"] as const) {
      selectLanguage(language);
      render();
      expect(controller.error).toBe(tr("MCP 连接 ID 与同步记录不符"));
    }
    expect(ipc.invoke).toHaveBeenCalledTimes(1);
  } finally {
    selectLanguage("system");
  }
});

it("does not replace a newly created ID with an older snapshot after reopening the manager", async () => {
  render();
  await settle();
  let completeCreate!: (result: AiConnectionIdRecord) => void;
  let completeRefresh!: (result: AiConnectionIdRecord[]) => void;
  ipc.invoke.mockImplementationOnce(() => new Promise((resolve) => { completeCreate = resolve; }));
  const creation = controller.create("server-one");
  render(false);
  ipc.invoke.mockImplementationOnce(() => new Promise((resolve) => { completeRefresh = resolve; }));
  render(true);
  completeCreate(created);
  await creation;
  completeRefresh([existing]);
  ipc.invoke.mockResolvedValueOnce([created, existing]);
  await settle();
  expect(controller.items).toEqual([created, existing]);
  expect(controller.loading).toBe(false);
});
