import { expect, it } from "vitest";
import { needsScriptDraft, needsScriptPreview, orderScripts, retainScriptDrafts, scriptLines, selectedScript } from "./scriptLibrary";

const disk = { id: "disk", name: "磁盘空间", content: "df -h", sortOrder: 1, createdAt: 1, updatedAt: 1 };
const memory = { ...disk, id: "memory", name: "内存", content: "free -h", sortOrder: 2 };
const load = { ...disk, id: "load", name: "负载", content: "uptime", sortOrder: 3 };

it("keeps drafts across pane moves and drops them when sessions are replaced or closed", () => {
  const drafts = new Map([["one", "edited"], ["two", ""]]);
  expect(retainScriptDrafts(drafts, [{ sessionId: "two" }, { sessionId: "one" }])).toBe(drafts);
  expect(retainScriptDrafts(drafts, [{ sessionId: "new" }, { sessionId: "two" }])).toEqual(new Map([["two", ""]]));
  expect(retainScriptDrafts(drafts, [{ sessionId: null }]).size).toBe(0);
});

it("pins favorites in library order without changing the synced list", () => {
  const items = [load, disk, memory];
  expect(orderScripts(items, ["missing", "load", "memory"])).toEqual([memory, load, disk]);
  expect(orderScripts(items)).toEqual([disk, memory, load]);
  expect(items).toEqual([load, disk, memory]);
});

it("requires a new selection when sync replaces or removes the previewed script", () => {
  const reordered = { ...disk, sortOrder: 7 };
  expect(selectedScript([reordered], disk)).toBe(reordered);
  expect(selectedScript([{ ...disk, content: "df -i" }], disk)).toBeUndefined();
  expect(selectedScript([{ ...disk, name: "another" }], disk)).toBeUndefined();
  expect(selectedScript([], disk)).toBeUndefined();
});

it("keeps newlines and control keys in a local draft and previews long commands", () => {
  for (const text of ["^C", "^Z", "^D", "x\n", "x\ry", "x\r\ny", "\x03", "\t", "\x7f", "\u2028"]) {
    expect(needsScriptDraft(text)).toBe(true);
    expect(needsScriptPreview(text)).toBe(true);
  }
  expect(scriptLines("x\r\ny\rz\n")).toEqual(["x", "y", "z", ""]);
  expect(needsScriptDraft("grep '^CPU' /tmp/stats")).toBe(false);
  expect(needsScriptPreview("grep '^CPU' /tmp/stats")).toBe(true);
  expect(needsScriptPreview("df -h")).toBe(false);
});
