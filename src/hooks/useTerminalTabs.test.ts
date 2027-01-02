import { appErrorMessage } from "../utils/errors";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import type { SavedConnection, TerminalEvent } from "../types";
import { terminalPaneTitle, type StoredTerminalWorkspace } from "../workspace/terminalStorage";
import { selectLanguage, tr } from "../i18n";

// A deterministic hook driver lets IPC completions be delivered out of order.
const driver = vi.hoisted(() => {
  const state = {
    slots: [] as unknown[],
    cursor: 0,
    effects: [] as (() => void)[],
    updates: 0,
  };
  return {
    state,
    react: {
      useRef(initial: unknown) {
        const i = state.cursor++;
        return (state.slots[i] ??= { current: initial });
      },
      useState(initial: unknown) {
        const i = state.cursor++;
        if (!(i in state.slots))
          state.slots[i] = typeof initial === "function" ? initial() : initial;
        return [
          state.slots[i],
          (update: unknown) => {
            state.updates++;
            state.slots[i] =
              typeof update === "function" ? update(state.slots[i]) : update;
          },
        ];
      },
      useEffect(effect: () => void, deps: unknown[]) {
        const i = state.cursor++,
          previous = state.slots[i] as unknown[] | undefined;
        if (
          !previous ||
          deps.some((value, index) => !Object.is(value, previous[index]))
        )
          state.effects.push(effect);
        state.slots[i] = deps;
      },
    },
  };
});
const ipc = vi.hoisted(() => ({
  invoke: vi.fn(),
}));
const storage = vi.hoisted(() => ({
  readStoredValue: vi.fn(),
  writeStoredValue: vi.fn(),
}));
vi.mock("react", () => driver.react);
vi.mock("@tauri-apps/api/core", () => ({
  invoke: ipc.invoke,
  Channel: class {
    constructor(public onmessage: (event: TerminalEvent) => void) {}
  },
}));
vi.mock("../utils/appStorage", () => storage);
import { useTerminalTabs } from "./useTerminalTabs";

function sendEvent(event: TerminalEvent, attempt = 0) {
  ipc.invoke.mock.calls.filter(([name]) => name === "ssh_connect")[attempt][1].events.onmessage(event);
}

function storedWorkspace(): StoredTerminalWorkspace {
  return {
    activeTabId: "tab-2",
    tabs: [
      {
        id: "tab-2",
        title: "server",
        target: "server",
        connectionId: "server",
        activeTerminalPaneId: "pane-2",
        terminalPanes: [
          { id: "pane-2", title: "terminal" },
          { id: "pane-3", title: "another terminal" },
        ],
      },
    ],
  };
}

const options = {
  modal: { confirm: vi.fn() },
  onConnectSuccess: vi.fn(),
  onConnectError: vi.fn(),
};
let hook: ReturnType<typeof useTerminalTabs>;
let storedConnection: SavedConnection | undefined;
let pending: ((session: string) => void)[];
function render() {
  driver.state.cursor = 0;
  driver.state.effects = [];
  hook = useTerminalTabs(options);
  driver.state.effects.forEach((effect) => effect());
}
async function restore(hasConnection = true, snapshot = storedWorkspace()) {
  storage.readStoredValue.mockReturnValue(snapshot);
  driver.state.slots = [];
  render();
  storedConnection = hasConnection ? { id: "server", host: "mock", port: 22, username: "mock" } as SavedConnection : undefined;
  hook.restoreWorkspace(storedConnection ? [storedConnection] : []);
  render();
  await hook.resizeTerminal("pane-2", 120, 30);
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", {
    setTimeout,
    clearTimeout,
    addEventListener() {},
    removeEventListener() {},
  });
  driver.state.updates = 0;
  storage.writeStoredValue.mockClear();
  ipc.invoke.mockReset();
  pending = [];
  ipc.invoke.mockImplementation(async (command: string) => {
    if (command === "get_saved_connection") {
      if (!storedConnection) throw new Error("连接已删除");
      return { ...storedConnection };
    }
    if (command === "ssh_connect") return new Promise<string>((resolve) => pending.push(resolve));
  });
  await restore();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("protects unsaved files when closing disconnected SSH tabs", async () => {
  options.modal.confirm.mockClear();
  hook.dirtyEditorTabs.add("tab-2");
  const closed = vi.fn();
  await hook.closeTabs(["tab-2"], closed);
  expect(closed).not.toHaveBeenCalled();
  expect(options.modal.confirm).toHaveBeenCalledWith(expect.objectContaining({ okText: "放弃修改并关闭" }));
  await options.modal.confirm.mock.calls[0][0].onOk();
  expect(closed).toHaveBeenCalledWith(["tab-2"]);
});

it("reuses pending and attached tmux terminals, then releases them on detach and SSH close", async () => {
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 1));
  const target = "mock@mock:22";
  const session = { id: 0, serverPid: 21, name: "dev", windows: [], clientPids: [] };
  const open = () => hook.openTmux("tab-2", target, session, [session])!;
  const initial = open();
  expect(open().paneId).toBe(initial.paneId);
  await vi.advanceTimersByTimeAsync(10);
  expect(pending).toHaveLength(1);
  pending[0]("attached");
  await vi.advanceTimersByTimeAsync(0);
  expect(ipc.invoke).toHaveBeenCalledWith("ssh_write", { sessionId: "attached", data: expect.stringContaining("attach-session") });
  sendEvent({ kind: "output", data: "\x1b]777;starssh-tmux;92\x07" });
  render();
  expect(open()).toMatchObject({ paneId: initial.paneId, clientPid: 92 });
  sendEvent({ kind: "output", data: "\x1b]777;starssh-tmux;0\x07" });
  render();
  const second = open();
  expect(second.paneId).not.toBe(initial.paneId);
  await vi.advanceTimersByTimeAsync(10);
  pending[1]("another");
  await vi.advanceTimersByTimeAsync(0);
  sendEvent({ kind: "closed" }, 1);
  render();
  expect(hook.tabs[0].terminalPanes.find((p) => p.id === second.paneId)?.tmux).toBeUndefined();
  expect(hook.openTmux("tab-2", "different-host", session, [])).toBeUndefined();
});

it("opens only the entered terminal", async () => {
  expect(pending).toHaveLength(0);
  const [entered, background] = hook.tabs[0].terminalPanes;
  expect(entered.output.snapshot()).toBe("");
  const first = hook.reconnectPane("pane-2");
  const duplicate = hook.reconnectPane("pane-2");
  await vi.advanceTimersByTimeAsync(0);
  expect(pending).toHaveLength(1);
  expect(entered.output.snapshot().split("\r\n")[0]).toContain("正在重新连接");
  expect(background.output.snapshot()).toBe("");
  pending[0]("resumed");
  await Promise.all([first, duplicate]);
  render();
  expect(hook.tabs[0].terminalPanes.map((pane) => pane.sessionId)).toEqual([
    "resumed",
    null,
  ]);
  await hook.reconnectPane("pane-2");
  expect(pending).toHaveLength(1);
  expect(ipc.invoke).not.toHaveBeenCalledWith("ssh_disconnect", expect.anything());
});

it("starts without SSH tabs when workspace restoration is disabled", () => {
  driver.state.slots = [];
  storage.readStoredValue.mockClear();
  render();
  hook.restoreWorkspace([], false);
  render();

  expect(hook.tabs).toEqual([]);
  expect(hook.activeTabId).toBe("");
  expect(pending).toHaveLength(0);
  expect(storage.readStoredValue).not.toHaveBeenCalledWith("workspace:terminals", expect.anything());
  hook.persistWorkspace();
  expect(storage.writeStoredValue).toHaveBeenCalledWith("workspace:terminals", {
    activeTabId: "",
    tabs: [],
  });
});

it("ignores tabs without panes instead of fabricating a terminal", async () => {
  const snapshot = storedWorkspace();
  snapshot.tabs[0].terminalPanes = [];
  await restore(true, snapshot);
  expect(hook.tabs).toEqual([]);
  expect(pending).toHaveLength(0);
});

it("names default shell tabs without changing their working directories or renumbering after a drag", async () => {
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 1));
  const snapshot = storedWorkspace();
  const panes = snapshot.tabs[0].terminalPanes;
  panes[0].title = "终端";
  panes[1].title = ".";
  panes[1].path = ".";
  panes[1].pathTarget = "mock@mock:22";
  await restore(true, snapshot);
  expect(hook.tabs[0].terminalPanes[1]).toMatchObject({ title: "终端 2", path: "." });

  const opening = hook.openTerminalAtPath("tab-2", ".");
  await vi.advanceTimersByTimeAsync(10);
  pending[0]("new-session");
  const id = await opening;
  render();
  expect(hook.tabs[0].terminalPanes[2]).toMatchObject({ title: "终端 3", path: "." });
  hook.reorderTerminalPane("tab-2", id!, "pane-2");
  render();
  expect(hook.tabs[0].terminalPanes.map((pane) => pane.title)).toEqual(["终端 3", "终端", "终端 2"]);
});

it("keeps shell numbers across language changes and restores explicit titles verbatim", async () => {
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 1));
  const snapshot = storedWorkspace();
  snapshot.tabs[0].terminalPanes = [
    { id: "pane-2", title: "终端" },
    { id: "pane-3", title: "终端 2", path: ".", pathTarget: "mock@mock:22" },
    { id: "pane-4", title: "终端 4" },
  ];
  await restore(true, snapshot);
  const labels = () => hook.tabs[0].terminalPanes.map(terminalPaneTitle);
  try {
    selectLanguage("en");
    expect(labels()).toEqual(["Terminal", "Terminal 2", "终端 4"]);
    const opening = hook.openTerminalAtPath("tab-2", ".");
    await vi.advanceTimersByTimeAsync(10);
    pending[0]("shell");
    await opening;
    render();
    expect(labels()).toEqual(["Terminal", "Terminal 2", "终端 4", "Terminal 3"]);
    expect(ipc.invoke).toHaveBeenCalledWith("ssh_write", { sessionId: "shell", data: "cd '.'\r" });

    const copy = hook.openTerminalAtPath("tab-2", ".", { title: "终端 5", command: "echo '终端 5'\r" });
    await vi.advanceTimersByTimeAsync(10);
    pending[1]("copy");
    await copy;
    expect(ipc.invoke).toHaveBeenCalledWith("ssh_write", { sessionId: "copy", data: "echo '终端 5'\r" });
    hook.persistWorkspace();
    const saved = storage.writeStoredValue.mock.lastCall![1];
    selectLanguage("ja");
    await restore(true, saved);
    expect(labels()).toEqual([tr("终端"), tr("终端 {0}", 2), "终端 4", tr("终端 {0}", 3), "终端 5"]);
    selectLanguage("zh-CN");
    expect(labels()).toEqual(["终端", "终端 2", "终端 4", "终端 3", "终端 5"]);
    await restore(false);
    hook.copyTab("tab-2");
    render();
    selectLanguage("ru");
    expect(terminalPaneTitle(hook.activeTab!.terminalPanes[0])).toBe(tr("终端"));
  } finally {
    selectLanguage("system");
  }
});

it("only restores a pane path if it belongs to the saved connection", async () => {
  const snapshot = storedWorkspace();
  const tab = snapshot.tabs[0];
  tab.target = "mock@mock:22";
  tab.terminalPanes[0].path = "/unscoped";
  tab.terminalPanes[1].path = "/srv";
  tab.terminalPanes[1].pathTarget = tab.target;
  await restore(true, snapshot);
  expect(hook.tabs[0].terminalPanes.map((pane) => pane.path)).toEqual([undefined, "/srv"]);

  hook.persistWorkspace();
  const saved = storage.writeStoredValue.mock.lastCall![1];
  await restore(true, saved);
  expect(pending).toHaveLength(0);
  expect(hook.tabs[0].terminalPanes.map((pane) => pane.path)).toEqual([undefined, "/srv"]);
});

it("never reuses an unopened pane's directory on a replacement host", async () => {
  const snapshot = storedWorkspace();
  const background = snapshot.tabs[0].terminalPanes[1];
  background.path = "/original";
  background.pathTarget = "mock@mock:22";
  await restore(true, snapshot);
  storedConnection = { ...storedConnection!, host: "replacement.test" };
  await hook.resizeTerminal("pane-3", 120, 30);
  for (const id of ["pane-2", "pane-3"]) {
    const attempt = hook.reconnectPane(id);
    await vi.advanceTimersByTimeAsync(0);
    pending[pending.length - 1](id);
    await attempt;
    render();
  }
  expect(hook.activeTab?.connection?.host).toBe("replacement.test");
  expect(hook.tabs[0].terminalPanes[1].path).toBeUndefined();
  expect(ipc.invoke).not.toHaveBeenCalledWith("ssh_write", expect.anything());
});

it("leaves no placeholder when the last SSH tab closes", async () => {
  await hook.closeTabs(["tab-2"]);
  render();

  expect(hook.tabs).toEqual([]);
  expect(hook.activeTabId).toBe("");
  hook.persistWorkspace();
  expect(storage.writeStoredValue).toHaveBeenCalledWith("workspace:terminals", {
    activeTabId: "",
    tabs: [],
  });
});

it("offers to re-enter a missing connection and retains its saved ID", async () => {
  await restore(false);
  await hook.reconnectPane("pane-2");
  expect(ipc.invoke).not.toHaveBeenCalledWith("ssh_connect", expect.anything());
  expect(hook.tabs[0].terminalPanes[0].output.snapshot()).toContain("重新填写连接」按钮");
  hook.persistWorkspace();
  expect(storage.writeStoredValue).toHaveBeenCalledWith("workspace:terminals", {
    activeTabId: "tab-2",
    tabs: expect.arrayContaining([expect.objectContaining({ connectionId: "server" })]),
  });
  hook.copyTab("tab-2");
  render();
  expect(hook.activeTab).toMatchObject({ target: "server", connectionId: "server" });
  expect(hook.activeTab?.terminalPanes[0].output.snapshot()).toContain("重新填写连接」按钮");
});

it("saves the latest active tab and panes before the debounce", async () => {
  const snapshot = storedWorkspace();
  snapshot.tabs.push({
    id: "tab-3",
    title: "another server",
    target: "another server",
    activeTerminalPaneId: "pane-4",
    terminalPanes: [{ id: "pane-4", title: "terminal" }],
  });
  await restore(true, snapshot);
  const reconnect = hook.reconnectPane("pane-2");
  await vi.advanceTimersByTimeAsync(0);
  pending[0]("session");
  await reconnect;
  hook.setActiveTabId("tab-3");
  hook.persistWorkspace();
  expect(storage.writeStoredValue).toHaveBeenCalledWith("workspace:terminals", {
    activeTabId: "tab-3",
    tabs: expect.arrayContaining([expect.objectContaining({
      terminalPanes: [
        expect.objectContaining({ id: "pane-2" }),
        expect.objectContaining({ id: "pane-3" }),
      ],
    })]),
  });
});

it("shows fingerprint guidance in the terminal and workspace when the confirmation window cannot open", async () => {
  ipc.invoke.mockRejectedValueOnce(new Error(
    "SSH connection failed: SSH host key confirmation unavailable. Open StarSSH to verify the server fingerprint.",
  ));
  await hook.reconnectPane("pane-2");
  render();
  const pane = hook.tabs[0].terminalPanes[0];
  const guidance = appErrorMessage(pane.connectionError);
  expect(guidance).toContain("无法打开服务器指纹确认窗口");
  expect(guidance).toContain("连接管理 → 服务器指纹");
  expect(pane.output.snapshot()).toContain(guidance);
  expect(pane.output.snapshot()).not.toContain("请检查用户名");
});

it("shows the reconnect hint after a failed attempt and allows retry", async () => {
  ipc.invoke.mockRejectedValueOnce(new Error("network unavailable"));
  await hook.reconnectPane("pane-2");
  render();
  const pane = hook.tabs[0].terminalPanes[0];
  expect(pane.connecting).toBe(false);
  expect(pane.output.snapshot()).toContain("重新进入此终端标签页可重试");
  const retry = hook.reconnectPane(pane.id);
  await vi.advanceTimersByTimeAsync(0);
  pending[0]("connected");
  await retry;
  render();
  expect(hook.tabs[0].terminalPanes[0].sessionId).toBe("connected");
});

it("coalesces repeated reconnect clicks into one SSH attempt", async () => {
  const first = hook.reconnectPane("pane-2");
  render();
  const second = hook.reconnectPane("pane-2");
  await vi.advanceTimersByTimeAsync(0);
  expect(pending).toHaveLength(1);
  pending[0]("session-one");
  await Promise.all([first, second]);
  render();
  expect(hook.tabs[0].terminalPanes[0].sessionId).toBe("session-one");
});

it.each(["reconnect", "row", "duplicate", "new pane"])("loads the saved endpoint and credentials at handshake for %s", async (entry) => {
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => setTimeout(callback, 1));
  const stale = hook.tabs[0].connection!;
  storedConnection = { ...storedConnection!, host: "updated.test", totpSecret: "new-fixture" };
  let attempt;
  if (entry === "reconnect") attempt = hook.reconnectPane("pane-2");
  if (entry === "row") attempt = hook.connect(stale);
  if (entry === "duplicate") hook.copyTab("tab-2");
  if (entry === "new pane") attempt = hook.openTerminalAtPath("tab-2", "/old-host-only");
  await vi.advanceTimersByTimeAsync(10);
  expect(ipc.invoke).toHaveBeenCalledWith("ssh_connect", {
    events: expect.anything(),
    request: expect.objectContaining({ host: "updated.test", totpSecret: "new-fixture" }),
  });
  pending[0]("fresh-session");
  await attempt;
  await vi.advanceTimersByTimeAsync(0);
  render();
  expect(hook.activeTab?.connection?.host).toBe("updated.test");
  expect(ipc.invoke).not.toHaveBeenCalledWith("ssh_write", expect.anything());
});

it("refuses to reconnect after a saved record is deleted", async () => {
  storedConnection = undefined;
  await hook.reconnectPane("pane-2");
  render();
  expect(ipc.invoke).not.toHaveBeenCalledWith("ssh_connect", expect.anything());
  expect(hook.tabs[0].terminalPanes[0].connectionError).toContain("已删除");
});

it("keeps workspace actions on the selected live shell when another pane reconnects to a new host", async () => {
  const first = hook.reconnectPane("pane-2");
  await vi.advanceTimersByTimeAsync(0);
  pending[0]("original");
  await first;
  render();
  await hook.resizeTerminal("pane-3", 120, 30);
  storedConnection = { ...storedConnection!, host: "replacement.test" };
  const second = hook.reconnectPane("pane-3");
  await vi.advanceTimersByTimeAsync(0);
  pending[1]("replacement");
  await second;
  render();
  expect(hook.activeTab?.connection?.host).toBe("mock");
  hook.setActiveTerminalPane("tab-2", "pane-3");
  render();
  expect(hook.activeTab?.connection?.host).toBe("replacement.test");
  expect(hook.activeTab?.terminalPanes.map((pane) => pane.sessionId)).toEqual(["original", "replacement"]);
});

it("uses the entered values for an unsaved connection", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => setTimeout(callback, 1));
  const attempt = hook.connect({ ...storedConnection!, id: undefined, host: "draft.test" });
  await vi.advanceTimersByTimeAsync(10);
  expect(ipc.invoke).not.toHaveBeenCalledWith("get_saved_connection", expect.anything());
  expect(ipc.invoke).toHaveBeenCalledWith("ssh_connect", {
    events: expect.anything(), request: expect.objectContaining({ host: "draft.test" }),
  });
  pending[0]("draft");
  expect(await attempt).toBe(true);
});
it("disconnects a late successful attempt after its tab was closed", async () => {
  const first = hook.reconnectPane("pane-2");
  await vi.advanceTimersByTimeAsync(0);
  await hook.closeTabs(["tab-2"]);
  render();
  pending[0]("orphan");
  await first;
  render();
  expect(ipc.invoke).toHaveBeenCalledWith("ssh_disconnect", {
    sessionId: "orphan",
  });
  expect(hook.tabs.some((tab) => tab.id === "tab-2")).toBe(false);
});
it("streams output without updating React layout state", async () => {
  const first = hook.reconnectPane("pane-2");
  await vi.advanceTimersByTimeAsync(0);
  pending[0]("session");
  await first;
  render();
  const before = driver.state.updates;
  for (let i = 0; i < 100; i++)
    sendEvent({ kind: "output", data: "log line\n" });
  expect(driver.state.updates).toBe(before);
  expect(hook.tabs[0].terminalPanes[0].output.snapshot()).toContain("log line");
});
it("closing the tab cancels a scheduled automatic reconnect", async () => {
  const first = hook.reconnectPane("pane-2");
  await vi.advanceTimersByTimeAsync(0);
  pending[0]("session");
  await first;
  render();
  sendEvent({ kind: "closed" });
  render();
  await hook.closeTabs(["tab-2"]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(pending).toHaveLength(1);
});

it("keeps early output, reconnects after an early close and ignores events from the old attempt", async () => {
  const first = hook.reconnectPane("pane-2");
  await vi.advanceTimersByTimeAsync(0);
  sendEvent({ kind: "output", data: "first banner" });
  sendEvent({ kind: "closed" });
  pending[0]("already-closed");
  await first;
  render();
  const firstPane = hook.tabs[0].terminalPanes[0];
  expect(firstPane.sessionId).toBeNull();
  expect(firstPane.output.snapshot()).toContain("first banner");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(pending).toHaveLength(2);
  sendEvent({ kind: "output", data: "stale output" });
  sendEvent({ kind: "output", data: "second banner" }, 1);
  pending[1]("live");
  await vi.advanceTimersByTimeAsync(0);
  render();
  const live = hook.tabs[0].terminalPanes[0];
  expect(live.sessionId).toBe("live");
  expect(live.output.snapshot()).toMatch(/已重新连接[^\n]*\r\nsecond banner/);
  expect(live.output.snapshot()).not.toContain("stale output");
});

it("sends literal command text and treats only standalone control keys as keystrokes", async () => {
  const first = hook.reconnectPane("pane-2");
  await vi.advanceTimersByTimeAsync(0);
  pending[0]("live");
  await first;
  const command = "grep -E '^CPU|^Date|^Zone' metrics.txt";
  const script = hook.sendScript("pane-2", [command, "^C", "^D", "^Z", "done"].join("\r\n"), {
    sessionId: "live", action: "execute",
  });
  await vi.advanceTimersByTimeAsync(500);
  await script;
  expect(ipc.invoke.mock.calls.filter(([name]) => name === "ssh_write").map(([, args]) => args.data))
    .toEqual([`${command}\r`, "\u0003", "\u0004", "\u001a", "done\r"]);
});

it("fills a single command without Enter and refuses unsafe terminal input", async () => {
  const first = hook.reconnectPane("pane-2");
  await vi.advanceTimersByTimeAsync(0);
  pending[0]("live");
  await first;
  const fill = { sessionId: "live", action: "fill" } as const;
  await hook.sendScript("pane-2", "df -h", fill);
  for (const content of ["one\ntwo", "one\rtwo", "^C", "^D", "^Z", "a\x1bb"]) {
    await expect(hook.sendScript("pane-2", content, fill)).rejects.toThrow("本地草稿");
  }
  expect(ipc.invoke.mock.calls.filter(([name]) => name === "ssh_write"))
    .toEqual([["ssh_write", { sessionId: "live", data: "df -h" }]]);
});

it("makes the shell usable while helper and directory checks are pending", async () => {
  hook.tabs[0].connection!.installStarSshHelper = true;
  let finishHelper!: (value: unknown) => void;
  let finishDirectoryCheck!: (value: unknown) => void;
  const implementation = ipc.invoke.getMockImplementation()!;
  ipc.invoke.mockImplementation((command: string, ...args: unknown[]) => {
    if (command === "install_star_ssh_helper") {
      return new Promise((resolve) => { finishHelper = resolve; });
    }
    if (command === "get_remote_data_dir") {
      return new Promise((resolve) => { finishDirectoryCheck = resolve; });
    }
    return implementation(command, ...args);
  });
  const reconnect = hook.reconnectPane("pane-2");
  await vi.advanceTimersByTimeAsync(0);
  pending[0]("session");
  await reconnect;
  render();
  expect(ipc.invoke).toHaveBeenCalledWith("install_star_ssh_helper", {
    request: { connection: hook.tabs[0].connection },
  });
  expect(hook.tabs[0].terminalPanes[0].sessionId).toBe("session");
  expect(hook.tabs[0].terminalPanes[0].connecting).toBe(false);
  expect(hook.tabs[0].helperSetup?.status).toBe("installing");
  await hook.sendRaw("pane-2", "pwd\r");
  expect(ipc.invoke).toHaveBeenCalledWith("ssh_write", { sessionId: "session", data: "pwd\r" });

  finishHelper({ installed: true });
  await vi.advanceTimersByTimeAsync(0);
  render();
  expect(hook.tabs[0].helperSetup?.status).toBe("checking-directory");
  finishDirectoryCheck({ configured: false, suggestedPath: "/home/mock/.star-ssh" });
  await vi.advanceTimersByTimeAsync(0);
  render();
  const setup = hook.tabs[0].helperSetup!;
  expect(setup.status).toBe("needs-directory");
  hook.completeHelperSetup("tab-2", setup);
  render();
  expect(hook.tabs[0].terminalPanes[0].sessionId).toBe("session");
  expect(hook.tabs[0].helperSetup?.status).toBe("ready");
});

it("shares helper preparation across simultaneous terminal reconnects to the same server", async () => {
  hook.tabs[0].connection!.installStarSshHelper = true;
  await hook.resizeTerminal("pane-3", 120, 30);
  let finishHelper!: (value: unknown) => void;
  const implementation = ipc.invoke.getMockImplementation()!;
  ipc.invoke.mockImplementation((command: string, ...args: unknown[]) =>
    command === "install_star_ssh_helper"
      ? new Promise((resolve) => {
          finishHelper = resolve;
        })
      : command === "get_remote_data_dir"
        ? Promise.resolve({ configured: true })
        : implementation(command, ...args),
  );
  const first = hook.reconnectPane("pane-2");
  const second = hook.reconnectPane("pane-3");
  await vi.advanceTimersByTimeAsync(0);
  pending[0]("session-one");
  pending[1]("session-two");
  await vi.advanceTimersByTimeAsync(0);
  expect(
    ipc.invoke.mock.calls.filter(
      ([name]) => name === "install_star_ssh_helper",
    ),
  ).toHaveLength(1);
  finishHelper({ installed: true, version: "0.1.0", platform: "linux-amd64" });
  await Promise.all([first, second]);
  await vi.advanceTimersByTimeAsync(0);
  render();
  expect(hook.tabs[0].terminalPanes.map((pane) => pane.sessionId)).toEqual([
    "session-one",
    "session-two",
  ]);
  expect(hook.tabs[0].helperSetup?.status).toBe("ready");
});

it("keeps SSH connected after helper failure and retries only helper setup", async () => {
  hook.tabs[0].connection!.installStarSshHelper = true;
  const install = vi.fn()
    .mockRejectedValueOnce(new Error("helper failed"))
    .mockResolvedValueOnce({ installed: true });
  const implementation = ipc.invoke.getMockImplementation()!;
  ipc.invoke.mockImplementation((command: string, ...args: unknown[]) => {
    if (command === "install_star_ssh_helper") return install();
    if (command === "get_remote_data_dir") return Promise.resolve({ configured: true });
    return implementation(command, ...args);
  });
  const reconnect = hook.reconnectPane("pane-2");
  await vi.advanceTimersByTimeAsync(0);
  pending[0]("session");
  await reconnect;
  await vi.advanceTimersByTimeAsync(0);
  render();
  expect(hook.tabs[0].helperSetup?.status).toBe("failed");
  expect(hook.tabs[0].terminalPanes[0].sessionId).toBe("session");

  await hook.prepareStarSshHelper("tab-2");
  render();
  expect(hook.tabs[0].helperSetup?.status).toBe("ready");
  expect(pending).toHaveLength(1);
  expect(ipc.invoke).not.toHaveBeenCalledWith("ssh_disconnect", expect.anything());
});

it("ignores obsolete helper results after stopping or losing the last shell", async () => {
  hook.tabs[0].connection!.installStarSshHelper = true;
  let finishInstall!: () => void;
  let finishDirectoryCheck!: (value: unknown) => void;
  const implementation = ipc.invoke.getMockImplementation()!;
  ipc.invoke.mockImplementation((command: string, ...args: unknown[]) => {
    if (command === "install_star_ssh_helper") {
      return new Promise<void>((resolve) => { finishInstall = resolve; });
    }
    if (command === "get_remote_data_dir") {
      return new Promise((resolve) => { finishDirectoryCheck = resolve; });
    }
    return implementation(command, ...args);
  });
  const reconnect = hook.reconnectPane("pane-2");
  await vi.advanceTimersByTimeAsync(0);
  pending[0]("session");
  await reconnect;
  render();
  hook.stopHelperSetup("tab-2", hook.tabs[0].helperSetup!);
  finishInstall();
  await vi.advanceTimersByTimeAsync(0);
  render();
  expect(hook.tabs[0].helperSetup?.status).toBe("stopped");
  expect(hook.tabs[0].terminalPanes[0].sessionId).toBe("session");

  const retry = hook.prepareStarSshHelper("tab-2");
  finishInstall();
  await vi.advanceTimersByTimeAsync(0);
  sendEvent({ kind: "closed" });
  finishDirectoryCheck({ configured: true });
  await retry;
  render();
  expect(hook.tabs[0].helperSetup).toBeUndefined();
  expect(hook.tabs[0].terminalPanes[0].sessionId).toBeNull();
});

it("disables an incompatible helper for the tab without disturbing its shell", async () => {
  hook.tabs[0].connection!.installStarSshHelper = true;
  const versionMismatch = { localSchemaVersion: 90, remoteSchemaVersion: 100 };
  const implementation = ipc.invoke.getMockImplementation()!;
  ipc.invoke.mockImplementation((command: string, ...args: unknown[]) =>
    command === "install_star_ssh_helper"
      ? Promise.reject(versionMismatch)
      : implementation(command, ...args),
  );
  const reconnect = hook.reconnectPane("pane-2");
  await vi.advanceTimersByTimeAsync(0);
  pending[0]("session");
  await reconnect;
  await vi.advanceTimersByTimeAsync(0);
  render();

  expect(hook.tabs[0].helperSetup).toEqual({
    status: "incompatible",
    ...versionMismatch,
  });
  await hook.prepareStarSshHelper("tab-2");
  expect(ipc.invoke.mock.calls.filter(([name]) => name === "install_star_ssh_helper")).toHaveLength(1);
  expect(ipc.invoke).not.toHaveBeenCalledWith("get_remote_data_dir", expect.anything());
  expect(ipc.invoke).not.toHaveBeenCalledWith("ssh_disconnect", expect.anything());
  await hook.sendRaw("pane-2", "pwd\r");
  expect(ipc.invoke).toHaveBeenCalledWith("ssh_write", { sessionId: "session", data: "pwd\r" });
});

it("places new panes before authentication completes and discards a late session after close", async () => {
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => setTimeout(callback, 1));
  const created = vi.fn();
  const ready = hook.openTerminalAtPath("tab-2", "/logs", { onCreated: created });
  const id = created.mock.calls[0][0] as string;
  await hook.resizeTerminal(id, 100, 40);
  await vi.advanceTimersByTimeAsync(1);
  expect(pending).toHaveLength(1);
  await hook.closeTerminalPane("tab-2", id);
  pending[0]("closed-pane");
  expect(await ready).toBeNull();
  expect(ipc.invoke).toHaveBeenCalledWith("ssh_disconnect", { sessionId: "closed-pane" });
  expect(ipc.invoke.mock.calls.filter(([name]) => name === "ssh_cancel_connect")).toHaveLength(1);
  expect(ipc.invoke.mock.calls.some(([name]) => name === "ssh_write")).toBe(false);
});

it("never sends a stale selection or the remaining lines of a script to a replacement session", async () => {
  const first = hook.reconnectPane("pane-2");
  await vi.advanceTimersByTimeAsync(0);
  pending[0]("original");
  await first;
  const script = hook.sendScript("pane-2", "first\nsecond", { sessionId: "original", action: "execute" });
  await vi.advanceTimersByTimeAsync(0);
  sendEvent({ kind: "closed" });
  const reconnect = hook.reconnectPane("pane-2");
  await vi.advanceTimersByTimeAsync(0);
  pending[1]("replacement");
  await reconnect;
  await vi.advanceTimersByTimeAsync(120);
  await script;
  for (const action of ["fill", "execute"] as const) {
    await hook.sendScript("pane-2", "stale", { sessionId: "original", action });
  }
  expect(ipc.invoke.mock.calls.filter(([name]) => name === "ssh_write")).toEqual([
    ["ssh_write", { sessionId: "original", data: "first\r" }],
  ]);
});
