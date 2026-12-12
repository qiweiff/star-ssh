import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hookDriver } from "../test/hookDriver";
import type { ConnectionPayload, KeyboardInteractiveRequest, TerminalTab } from "../types";
import { TerminalOutput } from "../utils/terminalOutput";
import { useSshAuthentication } from "./useSshAuthentication";

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn(), error: vi.fn() }));
vi.mock("react", async () => (await import("../test/hookDriver")).hookDriver.react);
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: ipc.listen }));
vi.mock("antd", () => ({ App: { useApp: () => ({ message: { error: ipc.error } }) } }));

const connection: ConnectionPayload = {
  host: "test.invalid", port: 2222, username: "tester", authType: "keyboardInteractive",
  password: "", privateKey: "", autoLoadFileManager: false, installStarSshHelper: false,
  enableX11Forwarding: false, x11Display: "",
};
function tab(id: string): TerminalTab {
  return {
    id, title: id, target: connection.host, connection, activeTerminalPaneId: id,
    terminalPanes: [{ id, title: id, connectAttemptId: id, sessionId: null, connecting: true, output: new TerminalOutput() }],
  };
}
const a = tab("first"), b = tab("second");
const otp: KeyboardInteractiveRequest = {
  requestId: "otp", attemptId: b.id, source: "app", host: connection.host, port: connection.port,
  username: connection.username, name: "", instructions: "", prompts: [{ prompt: "Verification code:", echo: false }],
};
const fingerprint: KeyboardInteractiveRequest = {
  ...otp, requestId: "fingerprint", attemptId: a.id, prompts: [],
  hostKey: { port: connection.port, fingerprint: "test-fingerprint" },
};
const arrival = "ssh-keyboard-interactive-request", cancellation = "ssh-keyboard-interactive-cancelled";
const listeners = new Map<string, (event: { payload: unknown }) => void>();
const render = (tabs = [a, b]) => hookDriver.render(() => useSshAuthentication(tabs));
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  ipc.invoke.mockReset().mockResolvedValue([]);
  ipc.listen.mockImplementation(async (event, callback) => {
    listeners.set(event, callback);
    return () => listeners.delete(event);
  });
});
afterEach(() => hookDriver.reset());

it("defers independent challenges to their initiating tabs, keeping responses only for the same request", async () => {
  ipc.invoke.mockResolvedValueOnce([fingerprint, otp]);
  render();
  await settle();
  render().dialog!.onDefer!([]);
  expect(render().dialog?.request.requestId).toBe("otp");
  render().dialog!.onDefer!(["draft"]);
  expect(render().dialog).toBeUndefined();
  expect(ipc.invoke).toHaveBeenCalledTimes(1);
  expect(render().pendingForTab(a)?.label).toBe("需要确认指纹");
  expect(render().pendingForTab(b)?.label).toBe("需要输入验证码");
  render().pendingForTab(b)!.reopen();
  const dialog = render().dialog!;
  expect(dialog.initialResponses).toEqual(["draft"]);
  await dialog.onRespond(["reply"], false);
  expect(ipc.invoke).toHaveBeenLastCalledWith("respond_keyboard_interactive", {
    requestId: otp.requestId, responses: ["reply"], cancelled: false,
  });
  listeners.get(cancellation)!({ payload: fingerprint.requestId });
  expect(render().pendingForTab(a)).toBeUndefined();
  expect(render().pendingForTab(b)).toBeUndefined();
});

it("reconciles cancellation and duplicate arrival events while loading the initial queue", async () => {
  let complete!: (requests: KeyboardInteractiveRequest[]) => void;
  ipc.invoke.mockReturnValueOnce(new Promise((resolve) => { complete = resolve; }));
  render();
  listeners.get(cancellation)!({ payload: fingerprint.requestId });
  listeners.get(arrival)!({ payload: otp });
  complete([fingerprint, otp]);
  await settle();
  expect(render().dialog?.request.requestId).toBe("otp");
  render().dialog!.onDefer!(["draft"]);
  listeners.get(cancellation)!({ payload: otp.requestId });
  expect(render().dialog).toBeUndefined();
  expect(render().pendingForTab(b)).toBeUndefined();
});

it("only assigns a challenge without an attempt to an unambiguous app workspace", async () => {
  const request = { ...otp, attemptId: undefined };
  ipc.invoke.mockResolvedValueOnce([request, { ...request, requestId: "mcp", source: "mcp" }]);
  render();
  await settle();
  expect(render().dialog?.onDefer).toBeUndefined();
  const wrongPort = { ...b, connection: { ...connection, port: 22 } };
  expect(render([wrongPort]).dialog?.onDefer).toBeUndefined();
  render([a, wrongPort]).dialog!.onDefer!([]);
  expect(render([a, wrongPort]).pendingForTab(a)).toBeDefined();
  expect(render([a, wrongPort]).dialog?.onDefer).toBeUndefined();
  await render([a, wrongPort]).dialog!.onRespond([], true);
  // The initiating workspace was closed while its auxiliary operation was still pending.
  expect(render([]).dialog?.request.requestId).toBe(request.requestId);
});

it("lets users reach another deferred request in the same workspace", async () => {
  ipc.invoke.mockResolvedValueOnce([fingerprint, { ...otp, attemptId: a.id }]);
  render();
  await settle();
  render().dialog!.onDefer!([]);
  render().dialog!.onDefer!(["draft"]);
  render().pendingForTab(a)!.reopen();
  expect(render().dialog?.request.requestId).toBe("fingerprint");
  render().dialog!.onDefer!([]);
  render().pendingForTab(a)!.reopen();
  expect(render().dialog?.request.requestId).toBe("otp");
  expect(render().dialog?.initialResponses).toEqual(["draft"]);
});
