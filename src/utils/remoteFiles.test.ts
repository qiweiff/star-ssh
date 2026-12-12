import { describe, expect, it } from "vitest";
import {
  isRemotePathInside,
  joinRemotePath,
  normalizeRemotePath,
  parentRemotePath,
  remotePathsEqual,
} from "./remoteFiles";

describe("normalizeRemotePath", () => {
  it("strips trailing slashes and collapses duplicates", () => {
    expect(normalizeRemotePath("/home/user/")).toBe("/home/user");
    expect(normalizeRemotePath("/home//user///")).toBe("/home/user");
    expect(normalizeRemotePath("/")).toBe("/");
    expect(normalizeRemotePath("///")).toBe("/");
  });

  it("keeps relative placeholders", () => {
    expect(normalizeRemotePath(".")).toBe(".");
    expect(normalizeRemotePath("")).toBe(".");
  });
});

describe("remotePathsEqual", () => {
  it("treats trailing slashes as the same directory", () => {
    expect(remotePathsEqual("/home/user", "/home/user/")).toBe(true);
    expect(remotePathsEqual("/home/user", "/home/user/docs")).toBe(false);
  });
});

describe("parentRemotePath", () => {
  it("returns the parent of a file or directory", () => {
    expect(parentRemotePath("/home/user/foo.txt")).toBe("/home/user");
    expect(parentRemotePath("/home/user/")).toBe("/home");
    expect(parentRemotePath("/foo")).toBe("/");
    expect(parentRemotePath("/")).toBe("/");
  });

  it("handles duplicate slashes in the file path", () => {
    expect(parentRemotePath("/home/user//foo.txt")).toBe("/home/user");
  });
});

describe("isRemotePathInside", () => {
  it("treats the folder itself and its descendants as inside", () => {
    expect(isRemotePathInside("/root/.profile", "/root")).toBe(true);
    expect(isRemotePathInside("/root/.ssh/config", "/root")).toBe(true);
    expect(isRemotePathInside("/root/.ssh/config", "/root/.ssh")).toBe(true);
    expect(isRemotePathInside("/root/.ssh", "/root/.ssh")).toBe(true);
  });

  it("does not treat sibling paths as inside", () => {
    expect(isRemotePathInside("/root2/.profile", "/root")).toBe(false);
    expect(isRemotePathInside("/root/.profile", "/root/.ssh")).toBe(false);
  });

  it("treats / as containing every path", () => {
    expect(isRemotePathInside("/etc/hosts", "/")).toBe(true);
  });
});

describe("joinRemotePath", () => {
  it("joins names onto a normalized base path", () => {
    expect(joinRemotePath("/", "etc")).toBe("/etc");
    expect(joinRemotePath("/home/user/", "foo.txt")).toBe("/home/user/foo.txt");
    expect(joinRemotePath("/home//user", "docs")).toBe("/home/user/docs");
  });
});
