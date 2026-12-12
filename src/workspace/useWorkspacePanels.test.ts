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

afterEach(() => hookDriver.reset());

it("opens a remote file over the current page without activating a file panel or SSH tab", () => {
  const tab: TerminalTab = { id: "dev", title: "dev", target: "dev", terminalPanes: [], activeTerminalPaneId: "" };
  const layout = selectWorkspaceSystemPage(defaultLayout, "environment");
  const setActiveTabId = vi.fn();
  const terminals = { setActiveTabId } as unknown as TerminalTabs;
  const updateLayout = vi.fn();
  const render = () => hookDriver.render(() => useWorkspacePanels(tab, terminals, layout, updateLayout));
  const file: RemoteFileEntry = { name: ".bashrc", path: ".bashrc", kind: "file", size: 0, permissions: "" };

  render().openFile(file);

  expect(render().editorRequest?.file).toBe(file);
  expect(updateLayout).not.toHaveBeenCalled();
  expect(setActiveTabId).not.toHaveBeenCalled();
});
