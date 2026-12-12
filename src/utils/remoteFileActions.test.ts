import { describe, expect, it } from "vitest";
import { isRemotePathAffectedByFile } from "./remoteFileActions";
import type { RemoteFileEntry } from "../types";

function entry(path: string, kind: RemoteFileEntry["kind"] = "file"): RemoteFileEntry {
  return {
    name: path.slice(path.lastIndexOf("/") + 1),
    path,
    kind,
    size: 0,
    permissions: "644",
  };
}

describe("isRemotePathAffectedByFile", () => {
  it("matches a deleted file after path normalization", () => {
    expect(isRemotePathAffectedByFile(entry("/tmp/a.txt"), "/tmp/a.txt")).toBe(true);
    expect(isRemotePathAffectedByFile(entry("/tmp/a.txt"), "/tmp/b.txt")).toBe(false);
  });

  it("treats a deleted folder as covering itself and its children", () => {
    const folder = entry("/tmp/docs/", "directory");
    expect(isRemotePathAffectedByFile(folder, "/tmp/docs")).toBe(true);
    expect(isRemotePathAffectedByFile(folder, "/tmp/docs/a.txt")).toBe(true);
    expect(isRemotePathAffectedByFile(folder, "/tmp/other")).toBe(false);
  });
});
