import { Children, isValidElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { hookDriver } from "../../test/hookDriver";
import { defaultMenu, menuFor, saveMenu } from "../../workspace/menuPreferences";
import { DefaultMenuSetting } from "./DefaultMenuSetting";

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), warning: vi.fn() }));
vi.mock("react", async original => {
  const { react } = (await import("../../test/hookDriver")).hookDriver;
  return { ...await original<typeof import("react")>(), ...react, useLayoutEffect: react.useEffect,
    useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read() };
});
vi.mock("antd", () => ({
  App: { useApp: () => ({ message: { warning: ipc.warning } }) }, Button: "button", Switch: "switch", Tooltip: "tooltip",
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke }));
vi.mock("../../utils/workspaceActivity", () => ({ useWorkspaceActive: () => true }));
vi.mock("../app-store/registry", () => ({ storeIcon: () => "svg" }));

type Control = { children?: ReactNode; "aria-label"?: string; onChange: (checked: boolean) => void; onClick: () => void };

function control(label: string) {
  const matches: Control[] = [];
  function visit(node: ReactNode) {
    if (!isValidElement<Control>(node)) return;
    if (node.props["aria-label"] === label || (node.type === "button" && node.props.children === label)) matches.push(node.props);
    Children.forEach(node.props.children, visit);
  }
  visit(hookDriver.render(DefaultMenuSetting));
  expect(matches, label).toHaveLength(1);
  return matches[0];
}

afterEach(() => { hookDriver.reset(); vi.unstubAllGlobals(); vi.resetAllMocks(); });

it("edits the live default menu without losing unavailable apps or overwriting server overrides", async () => {
  vi.stubGlobal("localStorage", { setItem: vi.fn(), removeItem: vi.fn() });
  ipc.invoke.mockResolvedValue({ apps: [{ id: "docker", name: "Docker" }, { id: "frp", name: "frp" }] });
  saveMenu(["workspace", "app:compose-redis", "system"]);
  saveMenu(["workspace", "docker"], "connection:custom");
  expect(control("工作区")).toMatchObject({ checked: true, disabled: true });
  await Promise.resolve();
  expect(ipc.invoke).toHaveBeenCalledWith("app_store_catalog", { refresh: false });
  expect(control("compose-redis")).toMatchObject({ checked: true });
  expect(control("Docker")).toMatchObject({ checked: false });
  control("frp").onChange(true);
  expect(menuFor()).toEqual(["workspace", "app:compose-redis", "system", "app:frp"]);
  control("上移 frp").onClick();
  expect(menuFor()).toEqual(["workspace", "app:compose-redis", "app:frp", "system"]);
  control("系统").onChange(false);
  expect(menuFor()).toEqual(["workspace", "app:compose-redis", "app:frp"]);
  control("恢复初始设置").onClick();
  expect(menuFor()).toBe(defaultMenu);
  expect(menuFor("connection:custom")).toEqual(["workspace", "docker"]);
  expect(ipc.warning).not.toHaveBeenCalled();
});
