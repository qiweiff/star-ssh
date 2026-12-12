import { describe, expect, it, vi } from "vitest";
import {
  applyRootListing,
  fileNodeExists,
  filePropertiesPopoverLayout,
  flattenVisibleFiles,
  hydrateExpandedFileNodes,
  mergeFileNodes,
  removeFileNodes,
  replaceDirectoryListing,
  retainExistingExpandedPaths,
  sortedExpandedDirectoryPaths,
  updateFileNode,
  type RemoteFileNode,
} from "./remoteFileTree";

function file(path: string, extra: Partial<RemoteFileNode> = {}): RemoteFileNode {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return {
    name,
    path,
    kind: extra.kind ?? "file",
    size: 0,
    permissions: "644",
    ...extra,
  };
}

describe("filePropertiesPopoverLayout", () => {
  it("opens above a lower row from the first frame and bounds the form to that side", () => {
    const { placement, anchorY, maxHeight } = filePropertiesPopoverLayout(328, 540);
    expect(placement).toBe("top");
    expect(anchorY).toBe(328);
    expect(maxHeight).toBeGreaterThan(0);
    expect(maxHeight).toBeLessThan(anchorY);
  });

  it("uses the space below when the viewport grows and keeps the anchor onscreen when it shrinks", () => {
    const taller = filePropertiesPopoverLayout(328, 900);
    expect(taller.placement).toBe("bottom");
    expect(taller.maxHeight).toBeLessThan(900 - taller.anchorY);
    const shorter = filePropertiesPopoverLayout(328, 240);
    expect(shorter.placement).toBe("top");
    expect(shorter.anchorY).toBe(239);
    expect(shorter.maxHeight).toBeLessThan(shorter.anchorY);
  });
});

describe("updateFileNode", () => {
  it("matches directory nodes even when the lookup path has a trailing slash", () => {
    const items = [
      file("/home/user/docs", {
        kind: "directory",
        childNodes: [file("/home/user/docs/a.txt")],
      }),
    ];

    const next = updateFileNode(items, "/home/user/docs/", (item) => ({
      ...item,
      childNodes: [],
    }));

    expect(next[0].childNodes).toEqual([]);
  });
});

describe("fileNodeExists", () => {
  it("finds nested nodes after path normalization", () => {
    const items = [
      file("/var/www", {
        kind: "directory",
        childNodes: [file("/var/www/index.html")],
      }),
    ];
    expect(fileNodeExists(items, "/var/www/")).toBe(true);
    expect(fileNodeExists(items, "/var/www/index.html")).toBe(true);
    expect(fileNodeExists(items, "/var/log")).toBe(false);
  });
});

describe("removeFileNodes", () => {
  it("removes deleted files from the current listing", () => {
    const items = [file("/tmp/a.txt"), file("/tmp/b.txt")];
    expect(removeFileNodes(items, ["/tmp/a.txt"]).map((item) => item.path)).toEqual([
      "/tmp/b.txt",
    ]);
  });

  it("removes a folder node and keeps siblings", () => {
    const items = [
      file("/tmp/keep", { kind: "directory" }),
      file("/tmp/gone", {
        kind: "directory",
        childNodes: [file("/tmp/gone/inner.txt")],
      }),
    ];
    expect(removeFileNodes(items, ["/tmp/gone/"]).map((item) => item.path)).toEqual([
      "/tmp/keep",
    ]);
  });
});

describe("flattenVisibleFiles", () => {
  it("expands folders when the stored key has a trailing slash", () => {
    const items = [
      file("/tmp/docs", {
        kind: "directory",
        childNodes: [file("/tmp/docs/a.txt")],
      }),
    ];
    expect(flattenVisibleFiles(items, ["/tmp/docs/"]).map((item) => item.path)).toEqual([
      "/tmp/docs",
      "/tmp/docs/a.txt",
    ]);
  });
});

describe("mergeFileNodes", () => {
  it("keeps nested children when a parent listing is replaced after creating a folder", () => {
    const previous: RemoteFileNode[] = [
      file("/tmp/docs", {
        kind: "directory",
        childNodes: [
          file("/tmp/docs/a.txt"),
          file("/tmp/docs/nested", {
            kind: "directory",
            childNodes: [file("/tmp/docs/nested/b.txt")],
          }),
        ],
      }),
      file("/tmp/logs", {
        kind: "directory",
        childNodes: [file("/tmp/logs/app.log")],
      }),
    ];

    const merged = mergeFileNodes(previous, [
      file("/tmp/docs", { kind: "directory" }),
      file("/tmp/logs", { kind: "directory" }),
      file("/tmp/新建文件夹", { kind: "directory" }),
    ]);

    expect(
      flattenVisibleFiles(merged, ["/tmp/docs", "/tmp/docs/nested", "/tmp/logs"]).map(
        (item) => item.path,
      ),
    ).toEqual([
      "/tmp/docs",
      "/tmp/docs/a.txt",
      "/tmp/docs/nested",
      "/tmp/docs/nested/b.txt",
      "/tmp/logs",
      "/tmp/logs/app.log",
      "/tmp/新建文件夹",
    ]);
  });

  it("drops directories that disappeared from the listing", () => {
    const merged = mergeFileNodes(
      [
        file("/tmp/keep", { kind: "directory", childNodes: [file("/tmp/keep/a.txt")] }),
        file("/tmp/gone", { kind: "directory", childNodes: [file("/tmp/gone/a.txt")] }),
      ],
      [file("/tmp/keep", { kind: "directory" })],
    );

    expect(merged.map((item) => item.path)).toEqual(["/tmp/keep"]);
    expect(merged[0].childNodes?.map((item) => item.path)).toEqual(["/tmp/keep/a.txt"]);
  });

  it("does not keep directory children when the same path is now a file", () => {
    const merged = mergeFileNodes(
      [file("/tmp/docs", { kind: "directory", childNodes: [file("/tmp/docs/a.txt")] })],
      [file("/tmp/docs")],
    );

    expect(merged[0].kind).toBe("file");
    expect(merged[0].childNodes).toBeUndefined();
  });
});

describe("replaceDirectoryListing", () => {
  it("refreshes one folder without emptying sibling or nested expansions", () => {
    const items: RemoteFileNode[] = [
      file("/tmp/docs", {
        kind: "directory",
        childNodes: [
          file("/tmp/docs/a.txt"),
          file("/tmp/docs/nested", {
            kind: "directory",
            childNodes: [file("/tmp/docs/nested/b.txt")],
          }),
        ],
      }),
      file("/tmp/logs", {
        kind: "directory",
        childNodes: [file("/tmp/logs/app.log")],
      }),
    ];

    const next = replaceDirectoryListing(items, "/tmp/docs", [
      file("/tmp/docs/a.txt"),
      file("/tmp/docs/nested", { kind: "directory" }),
      file("/tmp/docs/新建文件夹", { kind: "directory" }),
    ]);

    expect(
      flattenVisibleFiles(next, ["/tmp/docs", "/tmp/docs/nested", "/tmp/logs"]).map(
        (item) => item.path,
      ),
    ).toEqual([
      "/tmp/docs",
      "/tmp/docs/a.txt",
      "/tmp/docs/nested",
      "/tmp/docs/nested/b.txt",
      "/tmp/docs/新建文件夹",
      "/tmp/logs",
      "/tmp/logs/app.log",
    ]);
  });
});

describe("applyRootListing", () => {
  it("preserves expanded descendants when the current directory listing is reloaded", () => {
    const items: RemoteFileNode[] = [
      file("/home/user/src", {
        kind: "directory",
        childNodes: [file("/home/user/src/main.ts")],
      }),
    ];

    const next = applyRootListing(items, [
      file("/home/user/src", { kind: "directory" }),
      file("/home/user/新建文件夹", { kind: "directory" }),
    ]);

    expect(
      flattenVisibleFiles(next, ["/home/user/src"]).map((item) => item.path),
    ).toEqual(["/home/user/src", "/home/user/src/main.ts", "/home/user/新建文件夹"]);
  });
});

describe("sortedExpandedDirectoryPaths", () => {
  it("orders nested folders after their parents", () => {
    expect(
      sortedExpandedDirectoryPaths(["/tmp/docs/nested", "/tmp/docs", "/tmp/docs/nested/deep"]),
    ).toEqual(["/tmp/docs", "/tmp/docs/nested", "/tmp/docs/nested/deep"]);
  });
});

describe("retainExistingExpandedPaths", () => {
  it("drops expanded keys whose folders were deleted", () => {
    const items = [
      file("/tmp/keep", {
        kind: "directory",
        childNodes: [file("/tmp/keep/inner", { kind: "directory" })],
      }),
    ];
    expect(
      retainExistingExpandedPaths(items, ["/tmp/keep", "/tmp/keep/inner", "/tmp/gone"]),
    ).toEqual(["/tmp/keep", "/tmp/keep/inner"]);
  });
});

describe("hydrateExpandedFileNodes", () => {
  it("rebuilds expanded descendants onto a freshly loaded root tree", async () => {
    const rootItems = [file("/tmp/docs", { kind: "directory" })];
    const loadedPaths: string[] = [];

    const hydrated = await hydrateExpandedFileNodes(
      rootItems,
      ["/tmp/docs", "/tmp/docs/nested"],
      async (path) => {
        loadedPaths.push(path);
        if (path === "/tmp/docs") {
          return [
            file("/tmp/docs/a.txt"),
            file("/tmp/docs/nested", { kind: "directory" }),
          ];
        }
        return [file("/tmp/docs/nested/b.txt")];
      },
    );

    expect(loadedPaths).toEqual(["/tmp/docs", "/tmp/docs/nested"]);
    expect(
      flattenVisibleFiles(hydrated, ["/tmp/docs", "/tmp/docs/nested"]).map(
        (item) => item.path,
      ),
    ).toEqual([
      "/tmp/docs",
      "/tmp/docs/a.txt",
      "/tmp/docs/nested",
      "/tmp/docs/nested/b.txt",
    ]);
  });

  it("hydrates nested folders even when expanded keys are not parent-first", async () => {
    const loadedPaths: string[] = [];
    const hydrated = await hydrateExpandedFileNodes(
      [file("/tmp/docs", { kind: "directory" })],
      ["/tmp/docs/nested", "/tmp/docs"],
      async (path) => {
        loadedPaths.push(path);
        if (path === "/tmp/docs") {
          return [file("/tmp/docs/nested", { kind: "directory" })];
        }
        return [file("/tmp/docs/nested/b.txt")];
      },
    );

    expect(loadedPaths).toEqual(["/tmp/docs", "/tmp/docs/nested"]);
    expect(
      flattenVisibleFiles(hydrated, ["/tmp/docs", "/tmp/docs/nested"]).map(
        (item) => item.path,
      ),
    ).toEqual(["/tmp/docs", "/tmp/docs/nested", "/tmp/docs/nested/b.txt"]);
  });

  it("skips expanded paths that no longer exist after refreshing the root", async () => {
    const loadChildren = vi.fn(async () => []);

    const hydrated = await hydrateExpandedFileNodes(
      [file("/tmp/keep.txt")],
      ["/tmp/deleted"],
      loadChildren,
    );

    expect(hydrated).toEqual([file("/tmp/keep.txt")]);
    expect(loadChildren).not.toHaveBeenCalled();
  });

  it("keeps already-loaded grandchildren when a parent listing is hydrated", async () => {
    const rootItems: RemoteFileNode[] = [
      file("/tmp/docs", {
        kind: "directory",
        childNodes: [
          file("/tmp/docs/nested", {
            kind: "directory",
            childNodes: [file("/tmp/docs/nested/b.txt")],
          }),
        ],
      }),
    ];

    const hydrated = await hydrateExpandedFileNodes(
      rootItems,
      ["/tmp/docs"],
      async () => [
        file("/tmp/docs/nested", { kind: "directory" }),
        file("/tmp/docs/new.txt"),
      ],
    );

    expect(
      flattenVisibleFiles(hydrated, ["/tmp/docs", "/tmp/docs/nested"]).map(
        (item) => item.path,
      ),
    ).toEqual([
      "/tmp/docs",
      "/tmp/docs/nested",
      "/tmp/docs/nested/b.txt",
      "/tmp/docs/new.txt",
    ]);
  });
});
