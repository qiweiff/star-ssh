import { expect, it } from "vitest";
import type { ConnectionPayload, TerminalPane, TerminalTab, TmuxSessionInfo } from "../types";
import { TerminalOutput } from "../utils/terminalOutput";
import { tmuxAttachCommand, tmuxClientReader, tmuxTerminals } from "./tmux";

it("only puts a numeric tmux session ID on the terminal command line", () => {
  expect(tmuxAttachCommand(0)).toContain("sh '$0'");
  expect(tmuxAttachCommand(42)).toContain("sh '$42'");
  expect(() => tmuxAttachCommand(-1)).toThrow();
  expect(() => tmuxAttachCommand(NaN)).toThrow();
});

it("distinguishes split client markers from input echo and handles failed attach", () => {
  const read = tmuxClientReader();
  expect(read(tmuxAttachCommand(0))).toBeUndefined();
  expect(read("prompt\x1b]777;starssh-")).toBeUndefined();
  expect(read("tmux;13")).toBeUndefined();
  expect(read("5\x07output")).toBe(135);
  expect(read("output")).toBeUndefined();
  expect(read("\x1b]777;starssh-tmux;14\x07error\x1b]777;starssh-tmux;0\x07")).toBe(0);
});

it("tracks a client switching sessions across tabs without treating another host or a shell as local", () => {
  const connection = { username: "demo", host: "example.org", port: 22 } as ConnectionPayload;
  const pane: TerminalPane = {
    id: "a", title: "custom", connection, sessionId: "live", connecting: false,
    output: new TerminalOutput(), tmux: { serverPid: 21, session: 1, clientPid: 34 },
  };
  const tab: TerminalTab = {
    id: "test", title: "test", target: "demo@example.org:22", activeTerminalPaneId: "a",
    terminalPanes: [
      pane,
      { ...pane, id: "b", connection: { ...connection, host: "other.example.org" } },
      { ...pane, id: "c", title: "tmux dev", tmux: undefined },
      { ...pane, id: "d", sessionId: null },
    ],
  };
  const sessions: TmuxSessionInfo[] = [
    { id: 1, serverPid: 21, name: "dev", clientPids: [12], windows: [] },
    { id: 2, serverPid: 21, name: "build", clientPids: [34], windows: [] },
  ];
  const local = tmuxTerminals([tab], tab.target, sessions);
  expect(local.has(1)).toBe(false);
  expect(tmuxTerminals([tab], tab.target, [{ ...sessions[0], serverPid: 33 }]).size).toBe(0);
  expect(local.get(2)).toEqual({ tabId: "test", paneId: "a", clientPid: 34 });
});
