import { expect, it } from "vitest";
import type { TerminalTab } from "../types";
import { TerminalOutput } from "./terminalOutput";
import { workspaceReadiness } from "./workspaceReadiness";

const pane = {
  id: "terminal",
  title: "Terminal",
  sessionId: null,
  connecting: false,
  output: new TerminalOutput(),
};
const tab: TerminalTab = {
  id: "workspace",
  title: "example",
  target: "user@example:22",
  connection: {
    host: "example",
    port: 22,
    username: "user",
    authType: "password",
    password: "",
    privateKey: "",
    autoLoadFileManager: false,
    installStarSshHelper: true,
    enableX11Forwarding: false,
    x11Display: "",
  },
  activeTerminalPaneId: pane.id,
  terminalPanes: [pane],
};

it("distinguishes connecting, failed, and disconnected SSH workspaces", () => {
  expect(workspaceReadiness(tab).ssh.status).toBe("disconnected");
  expect(workspaceReadiness({
    ...tab,
    terminalPanes: [{ ...pane, connecting: true }],
  }).ssh.status).toBe("connecting");
  expect(workspaceReadiness({
    ...tab,
    terminalPanes: [{ ...pane, connectionError: "timeout" }],
  }).ssh).toEqual({ status: "failed", message: "timeout" });
});

it("requires actual helper readiness while exposing the connected SSH session", () => {
  const connected = { ...tab, terminalPanes: [pane, { ...pane, id: "secondary", sessionId: "ssh" }] };
  const helperSetup = { status: "failed", message: "installation failed" } as const;
  expect(workspaceReadiness(connected)).toMatchObject({
    ssh: { status: "ready", sessionId: "ssh" },
    helper: { status: "pending" },
  });
  expect(workspaceReadiness({ ...connected, helperSetup }).helper).toEqual({ status: "setup", setup: helperSetup });
  expect(workspaceReadiness({ ...connected, helperSetup: { status: "ready" } }).helper.status).toBe("ready");
  expect(workspaceReadiness({
    ...connected,
    connection: { ...tab.connection!, installStarSshHelper: false },
  }).helper.status).toBe("disabled");
});
