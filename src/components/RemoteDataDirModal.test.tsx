import { Children, isValidElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { hookDriver } from "../test/hookDriver";
import type { ConnectionPayload } from "../types";
import { RemoteDataDirModal } from "./RemoteDataDirModal";

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), success: vi.fn() }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  ...(await import("../test/hookDriver")).hookDriver.react,
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke }));
vi.mock("antd", () => ({
  Alert: "alert", App: { useApp: () => ({ message: { success: ipc.success } }) },
  Typography: { Paragraph: "p" },
}));
vi.mock("./RemotePathInput", () => ({ RemotePathInput: "input" }));
vi.mock("../utils/tabScopedModal", () => ({ ScopedModal: "modal" }));

afterEach(() => {
  hookDriver.reset();
  vi.resetAllMocks();
});

it("submits the default once, shows the conflicting entry, and accepts a successful retry", async () => {
  const path = "/var/lib/star-ssh";
  const connection: ConnectionPayload = {
    host: "server", port: 22, username: "test", authType: "privateKey", password: "", privateKey: "",
    autoLoadFileManager: false, installStarSshHelper: true, enableX11Forwarding: false, x11Display: "",
  };
  const info = { configured: false, path: "", suggestedPath: path, pointerPath: path + "/_data_location.json" };
  const onConfigured = vi.fn();
  const render = () => hookDriver.render(() => RemoteDataDirModal({ connection, info, onConfigured }));
  const error = `目录 ${path} 中含有未识别的条目 ".other.lock"。`;
  ipc.invoke.mockRejectedValueOnce(error);
  render().props.onOk();
  await vi.waitFor(() => {
    const children = Children.toArray(render().props.children);
    expect(children.some((child) => isValidElement<{ title: string }>(child) && child.props.title === error)).toBe(true);
  });
  expect(ipc.invoke).toHaveBeenCalledTimes(1);
  expect(ipc.invoke).toHaveBeenCalledWith("set_remote_data_dir", { request: { connection, path } });
  expect(onConfigured).not.toHaveBeenCalled();

  const result = { ...info, path, configured: true, migrated: false };
  ipc.invoke.mockResolvedValueOnce(result);
  render().props.onOk();
  await vi.waitFor(() => expect(onConfigured).toHaveBeenCalledWith(result));
  expect(ipc.invoke).toHaveBeenCalledTimes(2);
});
