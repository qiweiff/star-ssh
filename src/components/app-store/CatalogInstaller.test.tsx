import { isValidElement, type ComponentType, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { selectLanguage, tr } from "../../i18n";
import { hookDriver } from "../../test/hookDriver";
import type { ConnectionPayload } from "../../types";
import { InstallProgress, type InstallChannel } from "../InstallProgress";
import { CatalogInstaller } from "./CatalogInstaller";
import { InstallDialog } from "./InstallDialog";

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock("react", async (original) => {
  const { react } = (await import("../../test/hookDriver")).hookDriver;
  return { ...await original<typeof import("react")>(), ...react };
});
vi.mock("@tauri-apps/api/core", () => ({
  invoke: ipc.invoke,
  Channel: class {
    constructor(public onmessage: InstallChannel["onmessage"]) {}
  },
}));
vi.mock("antd", () => ({
  App: { useApp: () => ({ message: ipc }) }, Alert: "alert", Button: "button", Space: "div",
  Descriptions: "dl", Typography: { Text: "span" }, Select: "select",
}));
vi.mock("../../utils/tabScopedModal", () => ({ ScopedModal: "dialog" }));

afterEach(() => { hookDriver.reset(); vi.clearAllMocks(); });

function find<P>(node: ReactNode, type: ComponentType<P> | string): P | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = find(child, type);
      if (match) return match;
    }
  }
  if (!isValidElement<P & { children?: ReactNode }>(node)) return;
  return node.type === type ? node.props : find(node.props.children, type);
}

it("translates a cached installation blocker when the language changes", () => {
  const blocked = "管理商店应用需要 root 权限";
  const render = () => hookDriver.render(() => CatalogInstaller({
    app: { id: "tool-demo", name: "Demo", description: "", releases: [] },
    connection: {} as ConnectionPayload, revision: 1, locked: false, refresh: vi.fn(), onInstalling: vi.fn(),
    status: { arch: "amd64", dir: "/tmp/demo", version: "", state: "stopped", blocked },
    details: { source: "", service: "", notice: "" },
  }));
  try {
    for (const locale of ["en", "ja", "ru", "zh-CN"] as const) {
      selectLanguage(locale);
      const title = find<{ title: string }>(render(), "alert")?.title;
      expect(title).toBe(tr(blocked));
      expect(title === blocked).toBe(locale === "zh-CN");
    }
  } finally {
    selectLanguage("system");
  }
});

it("retranslates a failed minimized installation without sending another request", async () => {
  const reason = "管理商店应用需要 root 权限";
  const render = () => hookDriver.render(() => CatalogInstaller({
    app: { id: "tool-demo", name: "Demo", description: "", releases: [{ version: "1.2.3" }] },
    connection: {} as ConnectionPayload, revision: 1, locked: false, refresh: vi.fn(), onInstalling: vi.fn(),
    status: { arch: "amd64", dir: "/tmp/demo", version: "", state: "stopped" },
    details: { source: "", service: "", notice: "" },
  }));
  ipc.invoke.mockRejectedValueOnce(new Error(reason));
  try {
    selectLanguage("en");
    find<{ onClick: () => void }>(render(), "button")!.onClick();
    const dialog = find(render(), InstallDialog)!;
    (dialog.onOk as () => void)();
    dialog.onMinimize!();
    await vi.waitFor(() => expect(ipc.error).toHaveBeenCalledWith(tr(reason)));
    for (const locale of ["ja", "ru", "zh-CN"] as const) {
      selectLanguage(locale);
      expect(find<{ title: string }>(render(), "alert")?.title).toBe(tr(reason));
    }
    expect(ipc.invoke).toHaveBeenCalledOnce();
  } finally { selectLanguage("system"); }
});

it("installs a new catalog app with automatic card and dialog progress, then refreshes its status", async () => {
  // A test fixture only. Never register this ID in the production allowlist.
  const app = { id: "tool-demo" as const, name: "Demo", description: "", releases: [{ version: "1.2.3" }] };
  const connection = { host: "demo.test" } as ConnectionPayload;
  const onInstalling = vi.fn();
  const refresh = vi.fn(async () => {
    expect(find(render(), InstallProgress)?.step).toEqual({ stage: "refreshing" });
  });
  const render = () => hookDriver.render(() => CatalogInstaller({
    app, connection, revision: 8, locked: false, refresh, onInstalling,
    status: { arch: "amd64", dir: "/tmp/demo", version: "", state: "stopped" },
    details: { source: "Demo", service: "demo.service", notice: "测试应用" },
  }));
  const dialog = () => find(render(), InstallDialog)!;
  find<{ onClick: () => void }>(render(), "button")!.onClick();
  expect(dialog().title).toBe("安装 Demo");
  ipc.invoke.mockImplementationOnce(async (_command, { progress }: { progress: InstallChannel }) => {
    progress.onmessage({ stage: "uploading", percent: 48 });
    const bar = find(render(), InstallProgress);
    expect(bar).toMatchObject({ version: "1.2.3", step: { stage: "uploading", percent: 48 } });
    expect(find(InstallDialog(dialog()), InstallProgress)).toEqual(bar);
    dialog().onMinimize!();
    expect(dialog().open).toBe(false);
    expect(find(render(), InstallProgress)).toEqual(bar);
  });
  (dialog().onOk as () => void)();
  await vi.waitFor(() => expect(ipc.success).toHaveBeenCalledWith("Demo 安装成功"));
  expect(ipc.invoke).toHaveBeenCalledWith("app_store_install", {
    connection, request: { app: "catalog", id: "tool-demo", arch: "amd64", expected: "@stopped", revision: 8, version: "1.2.3" },
    progress: expect.anything(),
  });
  expect(onInstalling.mock.calls).toEqual([[true], [false]]);
  expect(refresh).toHaveBeenCalledOnce();
  expect(find(render(), InstallProgress)).toBeUndefined();
});
