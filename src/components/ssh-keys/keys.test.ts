import { describe, expect, it } from "vitest";
import type { TerminalTab } from "../../types";
import { grantRows, keyTargets, type AuthorizedKey, type AuthorizedKeys, type LocalKey } from "./keys";

const first: LocalKey = { id: "a", name: "笔记本", encrypted: true, fingerprint: "SHA256:one" };
const second: LocalKey = { ...first, id: "b", fingerprint: "SHA256:two" };
const record: AuthorizedKey = {
  path: "/home/demo/.ssh/authorized_keys", algorithm: "ssh-ed25519",
  fingerprint: first.fingerprint, comment: "old laptop", permissionIssue: null,
};
const file = (...keys: AuthorizedKey[]): AuthorizedKeys => ({ keys, installPath: record.path, usingDefaultPaths: false });

describe("SSH 授权列表", () => {
  it("同名密钥按完整指纹匹配，授权状态仅取自当前账号", () => {
    const keys = [first, second];
    expect(grantRows(keys, file(record)).map((row) => row.status)).toEqual(["granted", "missing"]);
    expect(grantRows(keys, file({ ...record, fingerprint: second.fingerprint })).map((row) => row.status))
      .toEqual(["missing", "granted"]);
    expect(grantRows(keys, file(record))[0].local?.name).toBe(first.name);
  });

  it("删除本地密钥后仍可管理远端公钥", () => {
    const rows = grantRows([second], file(record));
    expect(rows[1]).toEqual({ fingerprint: first.fingerprint, status: "granted", matches: [record] });
  });

  it("无权读取或没有可管理文件时不显示未授权", () => {
    expect(grantRows([first], undefined)[0].status).toBe("unknown");
    expect(grantRows([first], { ...file(), installPath: null })[0].status).toBe("unknown");
    expect(grantRows([first], file())[0].status).toBe("missing");
  });

  it("合并多文件中的同一公钥，保留撤销路径并区分权限异常", () => {
    const blocked = { ...record, permissionIssue: { path: record.path, repairable: true } };
    expect(grantRows([first], file(blocked))[0].status).toBe("permissions");
    const other = { ...record, path: record.path + "2" };
    const both = grantRows([first], file(blocked, other));
    expect(both).toHaveLength(1);
    expect(both[0].matches).toEqual([blocked, other]);
    expect(both[0].status).toBe("granted");
  });

  it("仅列出已连接的目标，同一账号去重，区分端口和账号", () => {
    const tab = (id: string, username: string, port = 22, connected = true) => ({
      id, title: id, connection: { username, host: "example.org", port }, activeTerminalPaneId: id,
      terminalPanes: [{ id, sessionId: connected ? "session-" + id : null, connecting: false }],
    } as TerminalTab);
    const result = keyTargets([tab("a", "dev"), tab("b", "dev"), tab("c", "ops"),
      tab("d", "dev", 2222), tab("e", "qa", 22, false)]);
    expect(result.map(({ sessionId }) => sessionId)).toEqual(["session-a", "session-c", "session-d"]);
  });
});
