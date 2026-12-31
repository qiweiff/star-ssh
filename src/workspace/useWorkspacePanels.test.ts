import { afterEach, expect, it, vi } from "vitest";
import type { TerminalTabs } from "../hooks/useTerminalTabs";
import { hookDriver } from "../test/hookDriver";
import type { RemoteFileEntry, TerminalTab } from "../types";
import { defaultLayout, selectWorkspaceSystemPage } from "./layout";
import { useWorkspacePanels } from "./useWorkspacePanels";

vi.mock("react", async () => {
  const { react } = (await import("../test/hookDriver")).hookDriver;
  return { ...react, useLayoutEffect: react.useEffect };
});
vi.mock("antd", () => ({ App: { useApp: () => ({ message: {} }) } }));
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

afterEach(() => hookDriver.reset());

it("reveals the editor in this workspace with a return path to the source page", () => {
  const tab: TerminalTab = { id: "dev", title: "dev", target: "dev", terminalPanes: [], activeTerminalPaneId: "" };
  const layout = selectWorkspaceSystemPage(defaultLayout, "environment");
  const setActiveTabId = vi.fn();
  const terminals = { setActiveTabId } as unknown as TerminalTabs;
  const updateLayout = vi.fn();
  const render = () => hookDriver.render(() => useWorkspacePanels(tab, terminals, layout, updateLayout));
  const file: RemoteFileEntry = { name: ".bashrc", path: ".bashrc", kind: "file", size: 0, permissions: "" };

  render().openFile(file);

  expect(render().editorRequest?.file).toBe(file);
  expect(updateLayout).toHaveBeenCalledOnce();
  const next = updateLayout.mock.calls[0][1]({ ...layout, fullscreen: "left", expandedFile: "files" });
  expect(next.navigation).toMatchObject({ view: "workspace", previousPage: "system", editor: "split" });
  expect(next.expandedFile).toBeUndefined();
  expect(next.fullscreen).toBeUndefined();
  expect(next.active).toBe(layout.active);
  expect(setActiveTabId).not.toHaveBeenCalled();
});

it("reveals the main file pane on its current side without creating extra tabs", () => {
  const tab: TerminalTab = { id: "dev", title: "dev", target: "dev", terminalPanes: [], activeTerminalPaneId: "" };
  const layout = { ...defaultLayout, fileSide: "right" as const, fullscreen: "left" as const };
  const update = vi.fn();
  const render = () => hookDriver.render(() => useWorkspacePanels(tab, {} as TerminalTabs, layout, update));
  render().revealFolder("/etc");
  const next = update.mock.calls[0][1](layout);
  expect(next.fullscreen).toBeUndefined();
  expect(next.active.right).toBe("files");
  expect(next.extraFiles).toHaveLength(0);
  expect(render().pathRequests.files.path).toBe("/etc");
});

it("checks the remote entry for terminal jumps and ignores stale lookups after changing servers", async () => {
  const connection = {
    host: "one.test", port: 22, username: "ops", authType: "password" as const, password: "",
    privateKey: "", autoLoadFileManager: false, installStarSshHelper: false, enableX11Forwarding: false, x11Display: "",
  };
  const tab: TerminalTab = { id: "dev", title: "dev", target: "dev", connection, terminalPanes: [], activeTerminalPaneId: "" };
  const update = vi.fn();
  const render = () => hookDriver.render(() => useWorkspacePanels(tab, {} as TerminalTabs, defaultLayout, update));
  const file = { name: "test.log", path: "/var/log/test.log", size: 10_000_000, kind: "file" };
  const position = { path: file.path, lineNumber: 13, column: 1 };
  invoke.mockResolvedValue({ items: [file] });
  const pending = render().openLocation(position);
  tab.target = "another";
  render();
  await pending;
  expect(render().editorRequest).toBeUndefined();
  expect(update).not.toHaveBeenCalled();

  tab.target = "dev";
  await render().openLocation(position);
  expect(invoke).toHaveBeenCalledWith("file_list", { request: { connection, path: "/var/log" } });
  expect(render().editorRequest).toMatchObject({ file, position });
});
