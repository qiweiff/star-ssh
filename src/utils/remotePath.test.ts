import { describe, expect, it, vi } from "vitest";
import {
  isRemoteFolderNameValid,
  pickerConfirmPath,
  readStoredFileManagerPath,
  remotePathCrumbs,
  remotePathMatchesAccept,
  remotePathName,
  remotePathPickerFallbacks,
  unusedRemoteFolderName,
} from "./remotePath";

import { connectionStorageKey, fileManagerConnectionKey, writeStoredValue } from "./appStorage";

it("only reads stored paths scoped to the selected connection", () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { setItem: storage.set.bind(storage), getItem: storage.get.bind(storage) });
  try {
    const server = { host: "server.test", username: "user", port: 22, authType: "password" } as const;
    const key = connectionStorageKey("file-manager", server);
    writeStoredValue(key, { path: "/srv" });
    expect(readStoredFileManagerPath(server)).toBeUndefined();
    writeStoredValue(key, { path: "/srv", connectionKey: fileManagerConnectionKey(server) });
    expect(readStoredFileManagerPath(server)).toBe("/srv");
    expect(readStoredFileManagerPath({ ...server, authType: "privateKey" })).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
  }
});

describe("remotePathName", () => {
  it("returns the last segment", () => {
    expect(remotePathName("/var/www/html")).toBe("html");
    expect(remotePathName("/etc/ssl/cert.pem")).toBe("cert.pem");
  });

  it("keeps the root path", () => {
    expect(remotePathName("/")).toBe("/");
    expect(remotePathName("///")).toBe("/");
  });
});

describe("remotePathCrumbs", () => {
  it("splits an absolute path into clickable crumbs", () => {
    expect(remotePathCrumbs("/var/www/html")).toEqual([
      { label: "/", path: "/" },
      { label: "var", path: "/var" },
      { label: "www", path: "/var/www" },
      { label: "html", path: "/var/www/html" },
    ]);
  });

  it("returns only root for empty, dot, or slash paths", () => {
    expect(remotePathCrumbs("/")).toEqual([{ label: "/", path: "/" }]);
    expect(remotePathCrumbs(".")).toEqual([{ label: "/", path: "/" }]);
    expect(remotePathCrumbs("")).toEqual([{ label: "/", path: "/" }]);
  });
});

describe("remotePathPickerFallbacks", () => {
  it("tries the typed path, its parent, file manager, home, then root", () => {
    expect(
      remotePathPickerFallbacks({
        value: "/etc/letsencrypt/live/example.com/fullchain.pem",
        fileManagerPath: "/var/www",
      }),
    ).toEqual([
      "/etc/letsencrypt/live/example.com/fullchain.pem",
      "/etc/letsencrypt/live/example.com",
      "/var/www",
      ".",
      "/",
    ]);
  });

  it("skips duplicates and empty values", () => {
    expect(
      remotePathPickerFallbacks({
        value: "/var/www",
        fileManagerPath: "/var/www",
      }),
    ).toEqual(["/var/www", "/var", ".", "/"]);
  });

  it("starts from file manager when the input is empty", () => {
    expect(
      remotePathPickerFallbacks({
        value: "  ",
        fileManagerPath: "/home/deploy",
      }),
    ).toEqual(["/home/deploy", ".", "/"]);
  });
});

describe("remotePathMatchesAccept", () => {
  it("allows every name when no filter is set", () => {
    expect(remotePathMatchesAccept("readme")).toBe(true);
  });

  it("matches certificate extensions case-insensitively", () => {
    expect(remotePathMatchesAccept("fullchain.PEM", [".pem", ".crt"])).toBe(true);
    expect(remotePathMatchesAccept("site.crt", [".pem", ".crt"])).toBe(true);
    expect(remotePathMatchesAccept("nginx.conf", [".pem", ".crt"])).toBe(false);
  });
});

describe("pickerConfirmPath", () => {
  it("selects the folder currently opened, not a highlighted child", () => {
    expect(
      pickerConfirmPath({
        mode: "directory",
        currentPath: "/home/star-ssh",
        selected: { kind: "directory", path: "/home/star-ssh/child" },
      }),
    ).toBe("/home/star-ssh");
    expect(
      pickerConfirmPath({
        mode: "directory",
        currentPath: "/home",
        selected: { kind: "file", path: "/home/readme" },
      }),
    ).toBe("/home");
  });

  it("only confirms a non-directory in file mode", () => {
    expect(
      pickerConfirmPath({
        mode: "file",
        currentPath: "/etc/ssl",
        selected: { kind: "file", path: "/etc/ssl/cert.pem" },
      }),
    ).toBe("/etc/ssl/cert.pem");
    expect(
      pickerConfirmPath({
        mode: "file",
        currentPath: "/etc/ssl",
        selected: { kind: "directory", path: "/etc/ssl/live" },
      }),
    ).toBeUndefined();
  });
});

describe("unusedRemoteFolderName", () => {
  it("builds a unique new-folder name", () => {
    expect(unusedRemoteFolderName([])).toBe("新建文件夹");
    expect(unusedRemoteFolderName(["新建文件夹", "logs"])).toBe("新建文件夹 (2)");
    expect(unusedRemoteFolderName(["新建文件夹", "新建文件夹 (2)"])).toBe(
      "新建文件夹 (3)",
    );
  });
});

describe("isRemoteFolderNameValid", () => {
  it("rejects empty names and path separators", () => {
    expect(isRemoteFolderNameValid("star-ssh")).toBe(true);
    expect(isRemoteFolderNameValid("  ")).toBe(false);
    expect(isRemoteFolderNameValid("home/star-ssh")).toBe(false);
    expect(isRemoteFolderNameValid("..")).toBe(false);
  });
});
