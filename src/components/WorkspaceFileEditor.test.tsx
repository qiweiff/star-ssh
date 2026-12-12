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
vi.mock("../utils/tabScopedModal", () => ({ ScopedModal: "modal", useScopedModal: () => ({ confirm: ipc.confirm }) }));
vi.mock("../utils/workspaceShortcuts", () => ({ registerWorkspaceShortcuts: () => () => {} }));
vi.mock("./RemoteEditorWorkspace", () => ({ RemoteEditorWorkspace: "editor-workspace" }));
import { WorkspaceFileEditor } from "./WorkspaceFileEditor";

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

function closeWindow() {
  (nodeOfType("modal").props.onCancel as (event: object) => void)({ stopPropagation() {} });
  vi.runOnlyPendingTimers();
  render();
}

function reopen() {
  const button = findNode(tree, (node) => node.props["aria-label"] === "重新打开编辑器");
  expect(button).toBeDefined();
  (button!.props.onClick as () => void)();
  render();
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
    onCreateTransferTasks: vi.fn(), onUpdateTransferTask: vi.fn(),
    onOpenTerminal: vi.fn(),
  };
});

afterEach(() => {
  hookDriver.reset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("retains tabs, active file and unsaved contents when closing and reopening the window", async () => {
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
  closeWindow();

  expect(nodeOfType("modal").props.open).toBe(false);
  expect(nodeOfType("modal").props.destroyOnHidden).not.toBe(true);
  expect(ipc.confirm).not.toHaveBeenCalled();
  expect(editor().files.map((item) => item.file.path)).toEqual(["/first.txt", "/second.txt"]);

  reopen();
  expect(nodeOfType("modal").props.open).toBe(true);
  expect(editor().activePath).toBe(firstFile.path);
  expect(editor().files[0]).toMatchObject({ content: "unsaved draft", savedContent: "saved" });
  expect(props.markDirtyEditor).toHaveBeenCalledOnce();
  expect(clean).not.toHaveBeenCalled();
  editor().onChange(firstFile.path, "saved");
  render();
  expect(clean).toHaveBeenCalledOnce();
  expect(ipc.invoke.mock.calls.filter(([command]) => command === "file_open_text")).toHaveLength(2);
});

it("keeps the window closed when an in-flight file load completes, then reuses its result", async () => {
  let complete!: (result: unknown) => void;
  ipc.invoke.mockImplementation((command: string) => command === "file_open_text"
    ? new Promise((resolve) => { complete = resolve; })
    : Promise.resolve({ path: "/", items: [] }));
  render();
  closeWindow();
  complete({ isText: true, content: "loaded in background" });
  await settle();

  expect(nodeOfType("modal").props.open).toBe(false);
  reopen();
  expect(editor().files[0]).toMatchObject({ state: "ready", content: "loaded in background" });
  expect(ipc.invoke.mock.calls.filter(([command]) => command === "file_open_text")).toHaveLength(1);
});

it("shows the requested file's directory when an external action reopens an existing tab", async () => {
  const draftFile = { ...firstFile, path: "/srv/first.txt" };
  const configFile = { ...firstFile, name: "site.conf", path: "/srv/nginx/conf.d/site.conf" };
  let listConfigDirectory!: (result: unknown) => void;
  ipc.invoke.mockImplementation((command, { request }) => {
    if (command === "file_open_text") {
      return Promise.resolve({ isText: true, content: "saved" });
    }
    if (command === "file_list" && request.path === "/srv") {
      return Promise.resolve({ path: "/srv", items: [draftFile] });
    }
    if (command === "file_list" && request.path === "/srv/nginx/conf.d") {
      return new Promise((resolve) => { listConfigDirectory = resolve; });
    }
    throw new Error(`Unexpected request ${command} ${request.path}`);
  });
  props.editorOpenRequest = { id: 1, file: draftFile, sourceDirectory: { path: "/srv", items: [draftFile] } };
  render();
  await settle();
  editor().onChange(draftFile.path, "unsaved draft");
  editor().onOpenFile(configFile);
  await settle();
  expect(editor().activePath).toBe(configFile.path);
  expect(editor().folderPath).toBe("/srv");
  closeWindow();

  const afterSave = vi.fn();
  props = { ...props, editorOpenRequest: { id: 2, file: configFile, afterSave } };
  render();

  expect(nodeOfType("modal").props.open).toBe(true);
  expect(editor().activePath).toBe(configFile.path);
  expect(editor().folderPath).toBe("/srv/nginx/conf.d");
  expect(editor().folderFiles).toEqual([]);
  expect(editor().files[0]).toMatchObject({ content: "unsaved draft" });
  expect(editor().files[1].afterSave).toBe(afterSave);
  expect(ipc.invoke.mock.calls.filter(([command]) => command === "file_open_text")).toHaveLength(2);

  listConfigDirectory({ path: "/srv/nginx/conf.d", items: [configFile] });
  await settle();
  expect(editor().folderFiles.map((file) => file.path)).toEqual([configFile.path]);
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
  expect(editor().folderPath).toBe("/srv/nginx/conf.d");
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
  expect(nodeOfType("modal").props.open).toBe(false);
  expect(findNode(tree, (node) => node.type === "editor-workspace")).toBeUndefined();
});

it("isolates editor buffers when the workspace switches to another server", async () => {
  render();
  await settle();
  editor().onChange(firstFile.path, "one.test draft");
  render();
  closeWindow();
  props = { ...props, connection: { ...props.connection!, host: "two.test" }, editorOpenRequest: undefined };
  render();
  expect(nodeOfType("modal").props.open).toBe(false);
  expect(findNode(tree, (node) => node.type === "editor-workspace")).toBeUndefined();
});

it("shares one draft across file panels and restores it when the SSH tab becomes active", async () => {
  const file = { ...firstFile, path: "/srv/config/first.txt" };
  props.editorOpenRequest = { id: 1, file, sourceDirectory: { path: "/srv", items: [] } };
  render();
  await settle();
  editor().onChange(file.path, "shared draft");
  closeWindow();

  props.editorOpenRequest = { id: 2, file, sourceDirectory: { path: "/srv/config", items: [file] } };
  render();
  expect(editor().files).toHaveLength(1);
  expect(editor().files[0].content).toBe("shared draft");
  expect(editor().folderPath).toBe("/srv/config");
  expect(editor().folderFiles.map((entry) => entry.path)).toEqual([file.path]);
  props.active = false;
  render();
  expect(nodeOfType("modal").props.open).toBe(false);
  props.active = true;
  render();
  expect(nodeOfType("modal").props.open).toBe(true);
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
