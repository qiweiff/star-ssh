import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dropUploadTargetFromEntry,
  isPointInsideElement,
  mouseDropTarget,
  reorderIds,
  visibleDropRowPath,
} from "./dragDrop";

describe("dropUploadTargetFromEntry", () => {
  it("targets a hovered folder", () => {
    expect(
      dropUploadTargetFromEntry(
        { path: "/var/www", kind: "directory" },
        "/var",
      ),
    ).toEqual({
      rowPath: "/var/www",
      targetDir: "/var/www",
    });
  });

  it("targets the current directory for empty space", () => {
    expect(dropUploadTargetFromEntry(undefined, "/var/www")).toEqual({
      rowPath: null,
      targetDir: "/var/www",
    });
  });

  it("highlights the hovered file row and uploads to its parent directory", () => {
    expect(
      dropUploadTargetFromEntry(
        { path: "/var/www/index.html", kind: "file" },
        "/var/www",
      ),
    ).toEqual({
      rowPath: "/var/www/index.html",
      targetDir: "/var/www",
    });
  });
});

describe("mouse sorting", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("uses the visible target and its current position within the list", () => {
    let top = 20;
    const row = { getBoundingClientRect: () => ({ top, height: 20 }) };
    const root = { contains: (target: unknown) => target === row } as HTMLElement;
    const hit = vi.fn().mockReturnValue({ closest: () => row });
    vi.stubGlobal("document", { elementFromPoint: hit });
    const point = { clientX: 30, clientY: 27 };

    expect(mouseDropTarget(root, "[data-conn-id]", point)).toEqual({ element: row, above: true });
    top = 10;
    expect(mouseDropTarget(root, "[data-conn-id]", point)).toEqual({ element: row, above: false });
    hit.mockReturnValue({ closest: () => ({}) });
    expect(mouseDropTarget(root, "[data-conn-id]", point)).toBeUndefined();
  });

  it("moves either direction and skips unchanged or stale targets", () => {
    const ids = ["first", "second", "third"];
    expect(reorderIds(ids, "first", "third", false)).toEqual(["second", "third", "first"]);
    expect(reorderIds(ids, "third", "first", true)).toEqual(["third", "first", "second"]);
    expect(reorderIds(ids, "first", "second", true)).toBeUndefined();
    expect(reorderIds(ids, "first", "removed", true)).toBeUndefined();
  });
});

describe("visibleDropRowPath", () => {
  it("only highlights a row that is currently visible", () => {
    const items = [{ path: "/var/www" }, { path: "/var/log" }];
    expect(
      visibleDropRowPath({ rowPath: "/var/www", targetDir: "/var/www" }, items),
    ).toBe("/var/www");
    expect(
      visibleDropRowPath({ rowPath: "/missing", targetDir: "/missing" }, items),
    ).toBeNull();
    expect(visibleDropRowPath({ rowPath: null, targetDir: "/var" }, items)).toBeNull();
  });
});

describe("native file drop hit testing", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("uses the foreground element at the scaled drop point", () => {
    const fileRow = {};
    const modal = {};
    const fileManager = { contains: (target: unknown) => target === fileRow } as HTMLElement;
    const elementFromPoint = vi.fn().mockReturnValueOnce(modal).mockReturnValueOnce(fileRow);
    vi.stubGlobal("window", { devicePixelRatio: 1.5 });
    vi.stubGlobal("document", { elementFromPoint });

    expect(isPointInsideElement(fileManager, 150, 300)).toBe(false);
    expect(isPointInsideElement(fileManager, 150, 300)).toBe(true);
    expect(elementFromPoint).toHaveBeenCalledWith(100, 200);
  });
});
