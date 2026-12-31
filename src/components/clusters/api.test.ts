import { describe, expect, it } from "vitest";
import type { TerminalTab } from "../../types";
import { deployed, nodeStatus, pairCandidates, type ClusterNode, type ClusterView } from "./api";

function node(id: string): ClusterNode {
  return { id, name: id, host: id, port: 22, publicKey: "", hostKey: "" };
}

const primary = node("a");
const local = node("b");
const other = node("c");
const cert = {
  id: "one", name: "example", hosts: ["example.test"], targets: [local.id, other.id],
  digest: "v2", expires: 1, autoRenew: true, renewDays: 30, renewable: true,
};
const view: ClusterView = {
  local: primary.id, pending: false, events: [],
  config: { id: "group", name: "demo", revision: 3, primary: primary.id,
    nodes: [primary, local, other], users: [], certificates: [cert] },
  receipts: {
    b: { revision: 3, at: 3, applied: { one: "v2" } },
    c: { revision: 2, at: 2, error: "offline", applied: { one: "v1" } },
  },
};

describe("cluster status", () => {
  it("distinguishes config revisions from deployed certificate versions", () => {
    expect(nodeStatus(view, primary)).toBe("主节点");
    expect(nodeStatus(view, local)).toBe("已同步");
    expect(nodeStatus(view, other)).toBe("待重试");
    expect(deployed(view, cert)).toBe("1 / 2");
    expect(deployed({ ...view, config: { ...view.config, revision: 4 } }, cert)).toBe("0 / 2");
    expect(deployed(view, { ...cert, targets: [] })).toBe("仅主节点");
  });

  it("shows only local deployment on a member with no information about peers", () => {
    const member = { ...view, local: local.id, receipts: { b: view.receipts.b } };
    expect(nodeStatus(member, other)).toBe("未查询");
    expect(deployed(member, cert)).toBe("1 / 1");
    expect(deployed(member, { ...cert, targets: [other.id] })).toBe("未分配");
  });

  it("offers only other connected root sessions with a ready helper", () => {
    function session(id: string, user = "root", ready = true, connected = true) {
      return {
        id, title: id, connection: { username: user, installStarSshHelper: true },
        terminalPanes: [{ id, sessionId: connected ? id : undefined }], activeTerminalPaneId: id,
        helperSetup: ready ? { status: "ready" } : undefined,
      } as TerminalTab;
    }
    const tabs = [session("here"), session("other"), session("pending", "root", false),
      session("closed", "root", true, false), session("limited", "dev")];
    expect(pairCandidates(tabs, "here").map(({ value }) => value)).toEqual(["other"]);
  });
});
