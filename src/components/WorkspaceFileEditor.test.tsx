import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { hookDriver } from "../test/hookDriver";
import type { RemoteEditorWorkspace } from "./RemoteEditorWorkspace";
import type { RemoteFileEntry } from "../types";

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), confirm: vi.fn(), error: vi.fn() }));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  ...(await import("../test/hookDriver")).hookDriver.react,
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke }));
vi.mock("antd", () => ({ App: { useApp: () => ({ message: { error: ipc.error, success: vi.fn() } }) }, Button: "button", Tooltip: "tooltip" }));
vi.mock("../utils/tabScopedModal", () => ({ useScopedModal: () => ({ confirm: ipc.confirm }) }));
vi.mock("../utils/workspaceShortcuts", () => ({ registerWorkspaceShortcuts: () => () => {} }));
vi.mock("./RemoteEditorWorkspace", () => ({ RemoteEditorWorkspace: "editor-workspace" }));
import { WorkspaceFileEditor } from "./WorkspaceFileEditor";
import { runRemoteFileAction } from "../utils/remoteFileActions";

type Node = ReactElement<Record<string, unknown>>;
let props: ComponentProps<typeof WorkspaceFileEditor>;
let tree: ReactNode;
const firstFile: RemoteFileEntry = {
  name: "first.txt", path: "/first.txt", kind: "file", size: 5,
  modifiedAt: 0, permissions: "644",
};

function findNode(node: ReactNode, predicate: (node: Node) => boolean): Node | undefined {
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findNode(item, predicate);
      if (found) return found;
    }
  }
  if (!isValidElement<Record<string, unknown>>(node)) return;
  if (predicate(node)) return node;
  for (const child of Object.values(node.props)) {
    if (isValidElement(child) || Array.isArray(child)) {
      const found = findNode(child as ReactNode, predicate);
      if (found) return found;
    }
  }
}

function nodeOfType(type: string) {
  const node = findNode(tree, (node) => node.type === type);
  if (!node) throw new Error(`Missing ${type}`);
  return node;
}

function editor() {
  return nodeOfType("editor-workspace").props as ComponentProps<typeof RemoteEditorWorkspace>;
}

function render() {
  tree = hookDriver.render(() => WorkspaceFileEditor(props));
}

async function settle() {
  await Promise.resolve();
  await Promise.resolve();
  render();
}

function setVisible(visible: boolean) {
  props = { ...props, active: visible, visible };
  render();
}

function dock() {
  return findNode(tree, (node) => node.props.className === "workspace-editor");
}

beforeEach(() => {
  hookDriver.reset();
  vi.useFakeTimers();
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  ipc.invoke.mockReset();
  ipc.confirm.mockReset();
  ipc.error.mockClear();
  ipc.invoke.mockImplementation(async (command: string) => {
    if (command === "file_open_text") return { isText: true, content: "saved" };
    if (command === "file_list") return { path: "/", items: [firstFile] };
    throw new Error(`Unexpected command ${command}`);
  });
  props = {
    active: true,
    connected: true,
    connection: {
      host: "one.test", port: 22, username: "root", authType: "password", password: "",
      privateKey: "", autoLoadFileManager: false, installStarSshHelper: false,
      enableX11Forwarding: false, x11Display: "",
    },
    editorOpenRequest: { id: 1, file: firstFile },
    onEditorOpenRequestHandled: vi.fn(),
    visible: true, maximized: false, onMaximize: vi.fn(), onOpenFolder: vi.fn(), onSummaryChange: vi.fn(),
  };
});

afterEach(() => {
  hookDriver.reset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("retains tabs, active file and unsaved contents when collapsing and restoring the editor", async () => {
  const clean = vi.fn();
  props.markDirtyEditor = vi.fn(() => clean);
  render();
  await settle();
  const secondFile = { ...firstFile, name: "second.txt", path: "/second.txt" };
  props = { ...props, editorOpenRequest: { id: 2, file: secondFile } };
  render();
  await settle();
  editor().onActiveChange(firstFile.path);
  editor().onChange(firstFile.path, "unsaved draft");
  render();
  setVisible(false);

  expect(dock()?.props.hidden).toBe(true);
  expect(props.onSummaryChange).toHaveBeenLastCalledWith({ count: 2, dirty: true });
  expect(ipc.confirm).not.toHaveBeenCalled();
  expect(editor().files.map((item) => item.file.path)).toEqual(["/first.txt", "/second.txt"]);

  setVisible(true);
  expect(dock()?.props.hidden).toBe(false);
  expect(editor().activePath).toBe(firstFile.path);
  expect(editor().files[0]).toMatchObject({ content: "unsaved draft", savedContent: "saved" });
  expect(props.markDirtyEditor).toHaveBeenCalledOnce();
  expect(clean).not.toHaveBeenCalled();
  editor().onChange(firstFile.path, "saved");
  render();
  expect(clean).toHaveBeenCalledOnce();
  expect(ipc.invoke.mock.calls.filter(([command]) => command === "file_open_text")).toHaveLength(2);
});

it("keeps the pane collapsed when an in-flight file load completes, then reuses its result", async () => {
  let complete!: (result: unknown) => void;
  ipc.invoke.mockImplementation((command: string) => command === "file_open_text"
    ? new Promise((resolve) => { complete = resolve; })
    : Promise.resolve({ path: "/", items: [] }));
  render();
  setVisible(false);
  complete({ isText: true, content: "loaded in background" });
  await settle();

  expect(dock()?.props.hidden).toBe(true);
  setVisible(true);
  expect(editor().files[0]).toMatchObject({ state: "ready", content: "loaded in background" });
  expect(ipc.invoke.mock.calls.filter(([command]) => command === "file_open_text")).toHaveLength(1);
});

it("reopens a draft from another page without listing a second directory or losing the save hook", async () => {
  render();
  await settle();
  editor().onChange(firstFile.path, "unsaved draft");
  setVisible(false);
  const afterSave = vi.fn();
  props = { ...props, editorOpenRequest: { id: 2, file: firstFile, afterSave } };
  setVisible(true);
  expect(editor().files[0]).toMatchObject({ content: "unsaved draft", afterSave });
  expect(ipc.invoke.mock.calls.map(([cmd]) => cmd)).toEqual(["file_open_text"]);
  ipc.invoke.mockResolvedValueOnce(undefined);
  editor().onSave(firstFile.path);
  await settle();
  expect(afterSave).toHaveBeenCalledWith(firstFile);
});

it("keeps the externally opened file active when an earlier read completes", async () => {
  const previousFile = { ...firstFile, name: "site.conf", path: "/tmp/site.conf" };
  const configFile = { ...previousFile, path: "/srv/nginx/conf.d/site.conf" };
  let finishPreviousRead!: (result: unknown) => void;
  ipc.invoke.mockImplementation((command, { request }) => {
    if (command === "file_list") return Promise.resolve({ path: request.path, items: [] });
    if (command === "file_open_text" && request.path === previousFile.path) {
      return new Promise((resolve) => { finishPreviousRead = resolve; });
    }
    if (command === "file_open_text" && request.path === configFile.path) {
      return Promise.resolve({ isText: true, content: "nginx config" });
    }
    throw new Error(`Unexpected request ${command} ${request.path}`);
  });
  props = { ...props, editorOpenRequest: { id: 1, file: previousFile } };
  render();
  props = { ...props, editorOpenRequest: { id: 2, file: configFile } };
  render();
  await settle();
  expect(editor().activePath).toBe(configFile.path);

  finishPreviousRead({ isText: true, content: "earlier file" });
  await settle();

  expect(editor().activePath).toBe(configFile.path);
  expect(editor().files.map(({ content }) => content)).toEqual(["earlier file", "nginx config"]);
});

it("still confirms explicitly closing an unsaved file and removes it only on confirmation", async () => {
  render();
  await settle();
  editor().onChange(firstFile.path, "unsaved draft");
  render();
  editor().onClose(firstFile.path);
  render();
  expect(editor().files).toHaveLength(1);
  expect(ipc.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "关闭未保存文件？" }));
  ipc.confirm.mock.calls[0][0].onOk();
  vi.runOnlyPendingTimers();
  render();
  expect(dock()).toBeUndefined();
  expect(props.onSummaryChange).toHaveBeenLastCalledWith({ count: 0, dirty: false });
});

it("isolates editor buffers when the workspace switches to another server", async () => {
  render();
  await settle();
  editor().onChange(firstFile.path, "one.test draft");
  render();
  setVisible(false);
  props = { ...props, connection: { ...props.connection!, host: "two.test" }, editorOpenRequest: undefined };
  render();
  expect(dock()).toBeUndefined();
  expect(props.onSummaryChange).toHaveBeenLastCalledWith({ count: 0, dirty: false });
});

it("shares one draft across file panels and restores it when the SSH tab becomes active", async () => {
  const file = { ...firstFile, path: "/srv/config/first.txt" };
  props.editorOpenRequest = { id: 1, file };
  render();
  await settle();
  editor().onChange(file.path, "shared draft");
  setVisible(false);

  props.editorOpenRequest = { id: 2, file };
  render();
  expect(editor().files).toHaveLength(1);
  expect(editor().files[0].content).toBe("shared draft");
  expect(editor().focusRequest).toBe(2);
  props.active = false;
  render();
  expect(dock()?.props.inert).toBe(true);
  props.active = true;
  render();
  expect(dock()?.props.inert).toBe(false);
  expect(ipc.invoke.mock.calls.map(([command]) => command)).toEqual(["file_open_text"]);
});

it("checks the opened revision and binds each overwrite confirmation to the remote revision it observed", async () => {
  const afterSave = vi.fn();
  props.editorOpenRequest = { id: 1, file: firstFile, afterSave };
  render();
  await settle();
  let remote = "another writer";
  const operations: string[] = [];
  ipc.invoke.mockImplementation(async (command, { request }) => {
    operations.push(command);
    if (command === "file_read") return remote;
    if (command !== "file_write") throw new Error(command);
    if (request.expectedContent !== remote) throw { kind: "conflict" };
    remote = request.content;
  });
  editor().onChange(firstFile.path, "my changes");
  editor().onSave(firstFile.path);
  await settle();
  expect(operations).toEqual(["file_write", "file_read"]);
  expect(remote).toBe("another writer");
  expect(ipc.confirm).toHaveBeenCalledTimes(1);

  remote = "changed again during confirmation";
  await ipc.confirm.mock.calls[0][0].onOk();
  expect(ipc.confirm).toHaveBeenCalledTimes(2);
  expect(remote).toBe("changed again during confirmation");
  expect(afterSave).not.toHaveBeenCalled();
  await ipc.confirm.mock.calls[1][0].onOk();
  render();
  expect(remote).toBe("my changes");
  expect(editor().files[0]).toMatchObject({ content: remote, savedContent: remote, saving: false });
  expect(ipc.invoke.mock.calls.filter(([cmd]) => cmd === "file_write").map(([, { request }]) => request.expectedContent))
    .toEqual(["saved", "another writer", "changed again during confirmation"]);
  expect(afterSave).toHaveBeenCalledTimes(1);
});

it("retains edits typed during a save and reports write errors without offering to overwrite", async () => {
  render();
  await settle();
  let complete!: () => void;
  ipc.invoke.mockImplementationOnce(() => new Promise<void>((resolve) => { complete = resolve; }));
  editor().onChange(firstFile.path, "submitted");
  editor().onSave(firstFile.path);
  editor().onChange(firstFile.path, "still typing");
  editor().onSave(firstFile.path);
  complete();
  await settle();
  expect(editor().files[0]).toMatchObject({ content: "still typing", savedContent: "submitted", saving: false });
  expect(ipc.invoke.mock.calls.filter(([cmd]) => cmd === "file_write")).toHaveLength(1);
  ipc.invoke.mockRejectedValueOnce("permission denied");
  editor().onSave(firstFile.path);
  await settle();
  expect(ipc.error).toHaveBeenCalledWith("permission denied");
  expect(ipc.confirm).not.toHaveBeenCalled();
  expect(editor().files[0].savedContent).toBe("submitted");
});

it("keeps a disconnected draft for the same server and saves after reconnecting", async () => {
  render();
  await settle();
  editor().onChange(firstFile.path, "draft");
  props.connected = false;
  render();
  editor().onSave(firstFile.path);
  expect(ipc.error).toHaveBeenCalledWith(expect.stringContaining("连接已断开"));
  expect(ipc.invoke).toHaveBeenCalledTimes(1);
  props.connected = true;
  render();
  expect(editor().files[0].content).toBe("draft");
  ipc.invoke.mockResolvedValueOnce(undefined);
  editor().onSave(firstFile.path);
  await settle();
  expect(editor().files[0].savedContent).toBe("draft");
});

it("ignores a late failed force-read after its tab was closed", async () => {
  ipc.invoke.mockResolvedValueOnce({ isText: false, reason: "binary" });
  render();
  await settle();
  let fail!: (error: Error) => void;
  ipc.invoke.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  editor().onForceRead(firstFile.path);
  render();
  editor().onClose(firstFile.path);
  render();
  fail(new Error("offline"));
  await settle();
  expect(dock()).toBeUndefined();
});

it("opens a terminal location in the existing draft without a second read", async () => {
  const afterSave = vi.fn();
  props.editorOpenRequest = { id: 1, file: firstFile, afterSave };
  render();
  await settle();
  editor().onChange(firstFile.path, "draft");
  const position = { path: firstFile.path, lineNumber: 3, column: 2 };
  props.editorOpenRequest = { id: 2, file: firstFile, position };
  render();
  expect(editor().targetPosition).toEqual(position);
  expect(editor().files[0].afterSave).toBe(afterSave);
  expect(editor().files[0].content).toBe("draft");
  expect(ipc.invoke).toHaveBeenCalledOnce();
});

it("keeps the draft when reconnecting to the same account with another authentication method", async () => {
  render();
  await settle();
  editor().onChange(firstFile.path, "draft");
  props.connection = { ...props.connection!, authType: "privateKey" };
  render();
  expect(editor().files[0].content).toBe("draft");
});

it("follows a renamed directory and saves its draft only to the new path", async () => {
  const file = { ...firstFile, path: "/old/first.txt" };
  props.editorOpenRequest = { id: 1, file };
  render();
  await settle();
  editor().onChange(file.path, "draft");
  render();
  ipc.invoke.mockResolvedValue(undefined);
  const directory = { ...file, path: "/old", name: "old", kind: "directory" } as const;
  await runRemoteFileAction({ connection: props.connection!, type: "rename", file: directory, value: "new" });
  render();
  expect(editor().activePath).toBe("/new/first.txt");
  editor().onSave(editor().activePath);
  await settle();
  expect(ipc.invoke).toHaveBeenLastCalledWith("file_write", {
    request: expect.objectContaining({ path: "/new/first.txt", content: "draft", expectedContent: "saved" }),
  });
});

it("retains a deleted draft for copying without allowing a stale write", async () => {
  render();
  await settle();
  editor().onChange(firstFile.path, "draft");
  render();
  ipc.invoke.mockResolvedValue(undefined);
  const remove = { type: "delete", file: firstFile, value: "" } as const;
  await runRemoteFileAction({ ...remove, connection: { ...props.connection!, username: "someone" } });
  render();
  expect(editor().files[0].readOnly).toBeFalsy();
  await runRemoteFileAction({ ...remove, connection: props.connection! });
  render();
  expect(editor().files[0]).toMatchObject({ content: "draft", detached: true, readOnly: true });
  editor().onSave(firstFile.path);
  expect(ipc.invoke).toHaveBeenLastCalledWith("file_delete", expect.anything());
  editor().onClose(firstFile.path);
  ipc.confirm.mock.calls[0][0].onOk();
  render();
  expect(dock()).toBeUndefined();
});

it("does not discard a different server's draft when an old confirmation completes", async () => {
  render();
  await settle();
  editor().onChange(firstFile.path, "old draft");
  editor().onClose(firstFile.path);
  const confirm = ipc.confirm.mock.calls[0][0];
  props = { ...props, connection: { ...props.connection!, host: "two.test" }, editorOpenRequest: { id: 2, file: firstFile } };
  render();
  await settle();
  editor().onChange(firstFile.path, "new draft");
  confirm.onOk();
  render();
  expect(editor().files[0].content).toBe("new draft");
});
