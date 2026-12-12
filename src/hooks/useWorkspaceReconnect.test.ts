import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { hookDriver } from "../test/hookDriver";
import type { ConnectionPayload, TerminalPane, TerminalTab } from "../types";
import { TerminalOutput } from "../utils/terminalOutput";
import { useWorkspaceReconnect } from "./useWorkspaceReconnect";

vi.mock("react", async () => {
  const { react } = (await import("../test/hookDriver")).hookDriver;
  return { ...react, useLayoutEffect: react.useEffect };
});
vi.mock("../utils/workspaceActivity", () => ({ useWorkspaceActive: () => true }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const connection: ConnectionPayload = {
  host: "server", port: 22, username: "tester", authType: "password", password: "", privateKey: "",
  autoLoadFileManager: false, installStarSshHelper: false, enableX11Forwarding: false, x11Display: "",
};
const pane: TerminalPane = { id: "active", title: "终端", sessionId: null, connecting: false, output: new TerminalOutput() };
const tab: TerminalTab = {
  id: "tab", title: "Server", target: "server", connection, activeTerminalPaneId: pane.id, terminalPanes: [pane],
};
const reconnect = vi.fn<(id: string) => Promise<void>>();
const render = (current?: TerminalTab) => hookDriver.render(() => useWorkspaceReconnect(current, reconnect));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { setInterval, clearInterval });
});
afterEach(() => {
  hookDriver.reset();
  vi.resetAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("offers reconnect only after the current pool reports a full disconnect", async () => {
  const read = vi.mocked(invoke);
  read.mockResolvedValueOnce("connected").mockResolvedValueOnce("connecting")
    .mockResolvedValueOnce("disconnected").mockRejectedValueOnce(new Error("status unavailable"));
  expect(render(tab)).toBeUndefined();
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledWith("ssh_pool_status", { connection });
  expect(render(tab)).toBeUndefined();
  await vi.advanceTimersByTimeAsync(2000);
  expect(render(tab)).toBeUndefined();
  await vi.advanceTimersByTimeAsync(2000);
  const action = render(tab);
  expect(action).toBeTypeOf("function");
  action?.();
  expect(reconnect).toHaveBeenCalledExactlyOnceWith(pane.id);
  await vi.advanceTimersByTimeAsync(2000);
  expect(render(tab)).toBeUndefined();
});

it("skips checks for inactive workspaces, missing profiles and workspaces with a live or connecting shell", async () => {
  expect(render()).toBeUndefined();
  expect(render({ ...tab, connection: undefined })).toBeUndefined();
  for (const state of [{ sessionId: "session" }, { connecting: true }]) {
    expect(render({ ...tab, terminalPanes: [pane, { ...pane, ...state, id: "sibling" }] })).toBeUndefined();
    await vi.advanceTimersByTimeAsync(4000);
  }
  expect(invoke).not.toHaveBeenCalled();
});

it("hides a previous server's action immediately when switching connections", async () => {
  vi.mocked(invoke).mockResolvedValueOnce("disconnected").mockResolvedValueOnce("connected");
  render(tab);
  await vi.advanceTimersByTimeAsync(0);
  expect(render(tab)).toBeTypeOf("function");
  const other = { ...tab, connection: { ...connection, host: "other" } };
  expect(render(other)).toBeUndefined();
  await vi.advanceTimersByTimeAsync(0);
  expect(render(other)).toBeUndefined();
});
