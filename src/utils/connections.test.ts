import { describe, expect, it } from "vitest";
import type { ConnectionForm, SavedConnection } from "../types";
import {
  buildConnectionGroups,
  connectionGroupOptions,
  formatConnectionTarget,
  initialConnectionFormValues,
  matchesSavedConnectionForm,
  normalizeGroupNames,
  toConnectionForm,
  toConnectionPayload,
} from "./connections";

it("requires opt-in for helper uploads on new connections and preserves saved choices", () => {
  expect(toConnectionPayload(initialConnectionFormValues).installStarSshHelper).toBe(false);
  const saved: SavedConnection = {
    ...toConnectionPayload(initialConnectionFormValues),
    id: "test", name: "test", group: "", notes: "", order: 0, createdAt: 1, updatedAt: 1,
    installStarSshHelper: true,
  };
  expect(toConnectionForm(saved).installStarSshHelper).toBe(true);
});

describe("saved connection group order", () => {
  const connection = (group: string): SavedConnection => ({
    ...toConnectionPayload(initialConnectionFormValues),
    id: group || "server", name: "server", group, notes: "", order: 0, createdAt: 1, updatedAt: 1,
  });
  const saved = ["implicit-b", "", "implicit-a"].map(connection);

  it("restores the default group at its saved position", () => {
    const names = (order: string[]) => buildConnectionGroups(saved, order).map((group) => group.name);
    expect(names(["", "team"])).toEqual(["", "team", "implicit-a", "implicit-b"]);
    expect(names(["team", "", "implicit-b"])).toEqual(["team", "", "implicit-b", "implicit-a"]);
    const groups = buildConnectionGroups(saved, ["team", "implicit-b", "implicit-a", ""]);
    expect(groups[groups.length - 1]).toEqual({ name: "", label: "默认分组", connections: [saved[1]] });
  });

  it("keeps the default group visible even with no connections or catalog", () => {
    expect(buildConnectionGroups([], ["team", ""]).map((g) => g.name)).toEqual(["team", ""]);
    expect(buildConnectionGroups([], [])).toEqual([{ name: "", label: "默认分组", connections: [] }]);
    expect(buildConnectionGroups([], ["", ""])).toHaveLength(1);
  });

  it("never adds a custom group when searching for the default group by name", () => {
    const names = ["默认分组", "默认分组测试", "Web"];
    const locked = connectionGroupOptions(names, [""], " 默认分组 ");
    expect(locked).toEqual([{ value: "", label: "默认分组", create: false, disabled: true }]);
    expect(connectionGroupOptions(names, ["Web"], "默认分组")[0]).toMatchObject({
      value: "", label: "默认分组", create: false, disabled: false,
    });
    expect(connectionGroupOptions(names, ["Web", ""], "")[0].disabled).toBe(false);
    expect(connectionGroupOptions(names, [""], "默认分组（自定义）")[0].value).toBe("默认分组");
    expect(connectionGroupOptions(names, [""], "Web 2")[0]).toMatchObject({ value: "Web 2", create: true });
  });

  it("distinguishes an existing named group from the built-in default and sorts each independently", () => {
    const custom = connection("默认分组");
    const shared = { ...custom, id: "shared", order: 9, defaultGroupOrder: 0 };
    const other = { ...connection(""), order: 1 };
    const [builtIn, named] = buildConnectionGroups([custom, other, shared], ["", "默认分组"]);
    expect(builtIn.connections).toEqual([shared, other]);
    expect(named.label).toBe("默认分组（自定义）");
    expect(named.connections).toEqual([custom, shared]);
    expect(named.connections[1]).toBe(builtIn.connections[0]);
    expect(toConnectionForm(shared).groups).toEqual(["默认分组", ""]);
    expect(matchesSavedConnectionForm(toConnectionForm(custom), shared)).toBe(false);
  });

  it("shows one shared record at independent positions in each group", () => {
    const shared = { ...connection("A"), id: "shared", order: 1, extraGroups: [{ group: "B", order: 0 }] };
    const others = [connection("A"), { ...connection("B"), order: 1 }];
    const [a, b, empty] = buildConnectionGroups([shared, ...others], ["A", "B", ""]);
    expect(a.connections).toEqual([others[0], shared]);
    expect(b.connections).toEqual([shared, others[1]]);
    expect(empty.connections).toEqual([]);
    expect(a.connections[1]).toBe(b.connections[0]);
    expect(buildConnectionGroups([shared], [""]).map(({ name }) => name)).toEqual(["", "A", "B"]);
  });

  it("deduplicates group names and detects group-only drafts by value", () => {
    const saved = { ...connection("A"), extraGroups: [{ group: "B", order: 99 }] };
    const form = toConnectionForm(saved);
    expect(form.groups).toEqual(["A", "B"]);
    expect(normalizeGroupNames([" A ", "  ", "A", "B", " A", "上海，南京"])).toEqual(["A", "B", "上海，南京"]);
    expect(matchesSavedConnectionForm(structuredClone(form), saved)).toBe(true);
    expect(matchesSavedConnectionForm({ ...form, groups: ["B"] }, saved)).toBe(false);
    expect(toConnectionForm(connection("")).groups).toEqual([""]);
    expect(initialConnectionFormValues.groups).toEqual([""]);
    expect(normalizeGroupNames([])).toEqual([""]);
    expect(normalizeGroupNames(["  "])).toEqual([""]);
    expect(normalizeGroupNames(["", "A", "", " B "])).toEqual(["A", "B", ""]);
  });
});

describe("keyboard-interactive connections", () => {
  const form: ConnectionForm = {
    ...initialConnectionFormValues,
    host: "server.example.com",
    sshUser: "alice",
    authType: "keyboardInteractive",
    sshSecret: "fixed-password",
  };

  it("stores the fixed password used by keyboard-interactive", () => {
    expect(toConnectionPayload(form)).toMatchObject({
      authType: "keyboardInteractive",
      password: "fixed-password",
      privateKey: "",
    });
  });

  it("restores the response when editing a saved connection", () => {
    const saved = {
      ...toConnectionPayload(form),
      id: "connection-1",
      name: "server",
      createdAt: 1,
      updatedAt: 1,
      group: "",
      notes: "",
      order: 1,
    } satisfies SavedConnection;

    expect(toConnectionForm(saved)).toMatchObject({
      authType: "keyboardInteractive",
      sshSecret: "fixed-password",
    });
    expect(formatConnectionTarget(saved)).toContain("(keyboard-interactive)");
  });

  it("restores an opted-in TOTP secret and clears it from a disabled configuration", () => {
    const seed = "otpauth://totp/alice?secret=EXAMPLE";
    const enabled = { ...form, sshTotpEnabled: true, sshTotpSeed: ` ${seed} ` };
    const saved = {
      ...toConnectionPayload(enabled),
      id: "connection-1", name: "server", createdAt: 1, updatedAt: 1, group: "", notes: "", order: 1,
    } satisfies SavedConnection;
    expect(saved.totpSecret).toBe(seed);
    expect(toConnectionForm(saved)).toMatchObject({ sshTotpEnabled: true, sshTotpSeed: seed });
    expect(toConnectionPayload({ ...enabled, sshTotpEnabled: false }).totpSecret).toBeUndefined();
    expect(toConnectionPayload({ ...enabled, authType: "password" }).totpSecret).toBeUndefined();
  });
});
