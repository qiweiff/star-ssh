import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isValidElement, type ReactNode } from "react";
import { hookDriver } from "../test/hookDriver";
import { McpApprovalProvider } from "./McpApprovalDock";
import { approvalSummary, pendingTasks } from "./mcpApprovalSummary";
import type { Task } from "./McpManagement";

const ipc = vi.hoisted(() => ({
  invoke: vi.fn(), notify: vi.fn(), click: vi.fn(), listen: vi.fn(), message: { error: vi.fn(), info: vi.fn() },
}));
vi.mock("react", async original => {
  const { react } = (await import("../test/hookDriver")).hookDriver;
  return { ...await original<typeof import("react")>(), ...react };
});
vi.mock("antd", async original => ({
  ...await original<typeof import("antd")>(), App: { useApp: () => ({ message: ipc.message }) },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: ipc.listen }));
vi.mock("../utils/mcpSystemNotification", () => ({
  notifyMcpApproval: ipc.notify, listenMcpApprovalClick: ipc.click,
}));
vi.mock("../utils/tabScopedModal", () => ({ ScopedModal: "modal" }));

beforeEach(() => {
  vi.stubGlobal("window", Object.assign(new EventTarget(), { setInterval, clearInterval, setTimeout, clearTimeout }));
  ipc.click.mockResolvedValue(() => {});
  ipc.listen.mockResolvedValue(() => {});
  ipc.notify.mockResolvedValue(undefined);
});
afterEach(() => { hookDriver.reset(); vi.resetAllMocks(); vi.unstubAllGlobals(); });

function request(id: string): Task {
  return { taskId: id, state: "waiting", target: "private.example", action: "terminal.run",
    args: { command: "private-cmd" }, created: 1, detail: "", label: "terminal", approval: true, needsInput: false };
}

type Props = {
  value?: { openReview?: (id: string) => void }; task?: Task; children?: ReactNode; "aria-label"?: string;
  decide?: (allowed: boolean) => void; onClick?: () => void;
};
function* elements(node: ReactNode): Generator<Props> {
  if (Array.isArray(node)) {
    for (const child of node) yield* elements(child);
  } else if (isValidElement<Props>(node)) {
    yield node.props;
    yield* elements(node.props.children);
  }
}
function render(account = "A") {
  const output = hookDriver.render(() =>
    McpApprovalProvider({ account, children: null, openUpdate: vi.fn() }));
  return [...elements(output)];
}
const card = (account?: string) => render(account).find(p => !!p.task);

it("keeps the displayed task stable, notifies only once, and debounces the decision", async () => {
  const first = request("a");
  const second = request("b");
  let tasks = [first];
  ipc.invoke.mockImplementation(async (cmd: string) => {
    if (cmd === "management_tasks") return tasks;
    tasks = [second];
  });
  render();
  await vi.waitFor(() => expect(card()?.task).toBe(first));
  tasks = [second, first];
  await ipc.listen.mock.calls[0][1]();
  await vi.waitFor(() => expect(ipc.notify).toHaveBeenCalledTimes(2));
  expect(card()?.task).toBe(first);
  expect(JSON.stringify(ipc.notify.mock.calls)).not.toContain("private");
  const decide = card()!.decide!;
  decide(true);
  decide(false);
  await vi.waitFor(() => expect(render().find(p => p.children === "下一项")).toBeDefined());
  expect(ipc.invoke.mock.calls.filter(([cmd]) => cmd === "management_review")).toEqual([
    ["management_review", { taskId: "a", approve: true, confirmation: "", local: {} }],
  ]);
  expect(card()).toBeUndefined();
  render().find(p => p.children === "下一项")!.onClick!();
  expect(card()?.task).toBe(second);
  expect(ipc.notify).toHaveBeenCalledTimes(2);
});

it("closing only hides the prompt and notification clicks never decide an expired request", async () => {
  const pending = request("pending");
  ipc.invoke.mockResolvedValue([pending, { ...request("queued"), state: "queued", autoApproved: true }]);
  render();
  await vi.waitFor(() => expect(card()?.task).toBe(pending));
  render().find(p => p["aria-label"] === "关闭提示")!.onClick!();
  expect(card()).toBeUndefined();
  ipc.click.mock.calls[0][0]("expired");
  expect(card()).toBeUndefined();
  ipc.click.mock.calls[0][0]("pending");
  await vi.waitFor(() => expect(card()?.task).toBe(pending));
  expect(ipc.notify).toHaveBeenCalledTimes(1);
  expect(ipc.invoke.mock.calls.every(([cmd]) => cmd === "management_tasks")).toBe(true);
});

it("ignores stale loads after switching profiles", async () => {
  let resolve!: (tasks: Task[]) => void;
  ipc.invoke.mockReturnValueOnce(new Promise<Task[]>(done => { resolve = done; })).mockResolvedValue([]);
  render("A");
  render("B");
  resolve([request("stale")]);
  await new Promise(done => setTimeout(done, 0));
  expect(card("B")).toBeUndefined();
  expect(ipc.notify).not.toHaveBeenCalled();
});

it("requires full review for input, selections, confirmations and incomplete summaries", () => {
  const simple = request("simple");
  expect(approvalSummary(simple)).toMatchObject({ review: false, summary: "private-cmd" });
  expect(approvalSummary({ ...simple, action: "forward.create", args: {
    forwardType: "local", listenAddr: "127.0.0.1:33210", targetAddr: "127.0.0.1:3210",
  }}).summary).toBe("127.0.0.1:33210 → 127.0.0.1:3210");
  for (const extra of [
    { needsInput: true }, { needsInput: undefined }, { resourceKind: "script" as const }, { fields: "token?" },
    { confirmation: "confirm" }, { args: { command: "echo ".repeat(50) } }, { action: "cluster.add" },
  ]) expect(approvalSummary({ ...simple, ...extra }).review).toBe(true);
  expect(pendingTasks([{ ...simple, expiresAt: 10 }, { ...simple, state: "queued" }], 10000)).toEqual([]);
});

it("does not switch the target under a review dialog when another system notification is clicked", async () => {
  ipc.invoke.mockResolvedValue([request("b"), request("a")]);
  render();
  await vi.waitFor(() => expect(card()?.task?.taskId).toBe("a"));
  render().find(p => p.value?.openReview)!.value!.openReview!("a");
  render();
  ipc.click.mock.calls[0][0]("b");
  expect(ipc.message.info).toHaveBeenCalledOnce();
  expect(ipc.invoke.mock.calls.every(([cmd]) => cmd === "management_tasks")).toBe(true);
});

it("replaces stale notices on a new request but never replaces a still-pending target", async () => {
  ipc.invoke.mockResolvedValue([request("a")]);
  render();
  await vi.waitFor(() => expect(card()?.task?.taskId).toBe("a"));
  ipc.invoke.mockResolvedValue([]);
  await ipc.listen.mock.calls[0][1]();
  await vi.waitFor(() => expect(card()).toBeUndefined());
  ipc.invoke.mockResolvedValue([request("b")]);
  await ipc.listen.mock.calls[0][1]();
  await vi.waitFor(() => expect(card()?.task?.taskId).toBe("b"));
});

it("shows the verified rule for existing forwards and requires review for mismatched or missing rules", () => {
  for (const action of ["forward.enable", "forward.disable", "forward.delete"]) {
    const task = { ...request("test"), action, args: { id: "rule" } };
    const current = { id: "rule", forwardType: "remote", listenAddr: "127.0.0.1:3200", targetAddr: "127.0.0.1:3300" };
    const summary = approvalSummary({ ...task, preview: { current } });
    expect(summary.review).toBe(false);
    expect(summary.summary).toContain("127.0.0.1:3200 → 127.0.0.1:3300");
    expect(approvalSummary(task).review).toBe(true);
    expect(approvalSummary({ ...task, preview: { current: { ...current, id: "other" } } }).review).toBe(true);
  }
});
