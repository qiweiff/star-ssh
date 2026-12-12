import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HookAPI } from "antd/es/modal/useModal";
import { hookDriver } from "../test/hookDriver";
import type { ConnectionPayload, RemoteFileEntry } from "../types";
import { pasteRemoteClipboardItems, useRemoteFileClipboard } from "./remoteFileClipboard";

const ipc = vi.hoisted(() => ({
  invoke: vi.fn(),
  message: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  ...(await import("../test/hookDriver")).hookDriver.react,
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke }));
vi.mock("antd", () => ({ App: { useApp: () => ({ message: ipc.message }) } }));
vi.mock("./osClipboard", () => ({ copyRemoteFilesToOsClipboard: vi.fn().mockResolvedValue(false) }));

const connection = { host: "one.test", port: 22, username: "user" } as ConnectionPayload;
const modal = { confirm: vi.fn() } as unknown as HookAPI;
const render = () => hookDriver.render(() => useRemoteFileClipboard(connection, modal));
function entry(path: string, kind: RemoteFileEntry["kind"] = "file"): RemoteFileEntry {
  return { path, kind, name: path.slice(path.lastIndexOf("/") + 1), size: 0, permissions: "644", modifiedAt: 0 };
}

beforeEach(() => { ipc.invoke.mockReset(); });
afterEach(() => { hookDriver.reset(); });

it("keeps only unfinished cuts after a partial move and refreshes both directories", async () => {
  const a = entry("/src/a"), b = entry("/src/b");
  const moves: string[] = [];
  let failOnB = true;
  ipc.invoke.mockImplementation(async (command, { request }) => {
    if (command === "file_list") return { path: "/dest", items: moves.includes(a.path) ? [entry("/dest/a")] : [] };
    if (command !== "file_rename") throw new Error(command);
    moves.push(request.oldPath);
    if (request.oldPath === b.path && failOnB) throw new Error("move interrupted");
    return null;
  });
  const refresh = vi.fn().mockResolvedValue(undefined);
  render().copy([a, b], "cut");
  expect(await render().paste("/dest", refresh)).toBe(false);
  expect(render().clipboard?.files).toEqual([b]);
  expect(refresh).toHaveBeenCalledWith(["/dest", "/src"]);

  failOnB = false;
  expect(await render().paste("/dest", refresh)).toBe(true);
  expect(render().clipboard).toBeNull();
  expect(moves).toEqual([a.path, b.path, b.path]);
});

it("serializes repeated paste and preserves a new clipboard selection made during the move", async () => {
  let finish!: () => void;
  ipc.invoke.mockImplementation((command) => command === "file_list"
    ? Promise.resolve({ path: "/dest", items: [] })
    : new Promise<void>((resolve) => { finish = resolve; }));
  render().copy([entry("/src/a")], "cut");
  const refresh = vi.fn().mockResolvedValue(undefined);
  const inFlight = render().paste("/dest", refresh);
  expect(await render().paste("/dest", refresh)).toBe(false);
  const next = entry("/src/new");
  render().copy([next], "cut");
  finish();
  expect(await inFlight).toBe(true);
  expect(render().clipboard?.files).toEqual([next]);
  expect(ipc.invoke.mock.calls.map(([cmd]) => cmd)).toEqual(["file_list", "file_rename"]);
});

it("uses a single replacement operation after confirmation and leaves a failed move pending", async () => {
  const file = entry("/src/a");
  const completed = vi.fn();
  const resolveConflict = vi.fn().mockResolvedValue("overwrite");
  ipc.invoke.mockRejectedValueOnce("move failed");
  await expect(pasteRemoteClipboardItems({
    connection, clipboard: { files: [file], mode: "cut" }, targetDir: "/dest",
    targetFiles: [entry("/dest/a")], resolveConflict, onComplete: completed, onWarning: vi.fn(),
  })).rejects.toBe("move failed");
  expect(resolveConflict).toHaveBeenCalledWith("a");
  expect(ipc.invoke.mock.calls).toEqual([["file_rename", {
    request: { connection, oldPath: "/src/a", newPath: "/dest/a", overwrite: true },
  }]]);
  expect(completed).not.toHaveBeenCalled();
});

it("reserves names already written by the same batch and copies under the chosen new name", async () => {
  const files = [entry("/one/a.txt"), entry("/two/a.txt")];
  const resolveConflict = vi.fn().mockResolvedValue("rename");
  await pasteRemoteClipboardItems({
    connection, clipboard: { files, mode: "copy" }, targetDir: "/dest", targetFiles: [],
    resolveConflict, onComplete: vi.fn(), onWarning: vi.fn(),
  });
  expect(resolveConflict).toHaveBeenCalledOnce();
  expect(ipc.invoke.mock.calls.map(([command, { request }]) => [command, request.targetPath, request.overwrite]))
    .toEqual([["file_copy", "/dest/a.txt", false], ["file_copy", "/dest/a (1).txt", false]]);
});

it.each(["cut", "copy"] as const)("rejects %s into the source or its descendants before sending an operation", async (mode) => {
  const clipboard = { files: [entry("/src/tree", "directory")], mode };
  for (const targetDir of ["/src/tree", "/src/tree/child"]) {
    await expect(pasteRemoteClipboardItems({
      connection, clipboard, targetDir, targetFiles: [], resolveConflict: vi.fn(),
      onComplete: vi.fn(), onWarning: vi.fn(),
    })).rejects.toThrow("自身内部");
  }
  expect(ipc.invoke).not.toHaveBeenCalled();
});
