import { describe, expect, it, vi } from "vitest";
import { remoteFileMenuItems } from "./RemoteFileContextMenuItems";

function layout(items: ReturnType<typeof remoteFileMenuItems>) {
  return items.map((item) => item?.type === "divider" ? "|" : item?.key);
}

describe("remote file context menu", () => {
  const required = { onDownload: vi.fn(), onCopyPath: vi.fn(), onCopyName: vi.fn(), onDelete: vi.fn() };

  it("omits unavailable groups and their dividers from a multi-selection", () => {
    const items = remoteFileMenuItems(required, 2);
    expect(layout(items)).toEqual([
      "selectedCount", "|", "download", "|", "copyPath", "copyName", "|", "delete",
    ]);
    expect(items[items.length - 1]).toMatchObject({ danger: true });
  });

  it("keeps clipboard actions together and all commands text-only", () => {
    const noop = () => {};
    const items = remoteFileMenuItems({
      ...required, onCreateFile: noop, onCreateFolder: noop, onOpen: noop, onOpenTerminal: noop,
      onCut: noop, onCopy: noop, onPaste: noop, onProperties: noop, onChmod: noop, onRename: noop,
    });
    expect(layout(items)).toEqual([
      "createFile", "createFolder", "|", "open", "openTerminal", "download",
      "|", "cut", "copy", "paste", "|", "copyPath", "copyName",
      "|", "properties", "chmod", "|", "rename", "delete",
    ]);
    expect(items.find((item) => item?.key === "paste")).toMatchObject({ disabled: true });
    expect(items.every((item) => item && !("icon" in item))).toBe(true);
  });
});
