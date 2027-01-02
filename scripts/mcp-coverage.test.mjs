import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (path) => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const rows = read("docs/mcp-coverage.md").split(/\r?\n/).filter(line => line.startsWith("| ")).slice(2);
const column = (index) => rows.flatMap(line =>
  Array.from(line.split("|")[index].matchAll(/\x60([^\x60]+)\x60/g), match => match[1]));

it("classifies every production desktop command exactly once", () => {
  const handler = read("src-tauri/src/lib.rs").split("tauri::generate_handler![")[1].split("])")[0];
  const commands = handler.replace(/#\[cfg\(debug_assertions\)\]\s*open_devtools,/, "")
    .split(",").map(s => s.trim()).filter(Boolean);
  expect(column(4).sort()).toEqual(commands.sort());
});

it("maps the preferences page to the existing desktop.open section", () => {
  const entry = rows.find(line => line.split("|")[4].includes("`get_app_preferences`"));
  expect(entry?.split("|")[2]).toContain("`desktop.open`");
  expect(read("src-tauri/src/management/catalog.rs"))
    .toMatch(/"desktop\.open"[^;]*"section:[^"]*\bpreferences\b/);
});

it("reserves local MCP ID management and script selection for the desktop", () => {
  for (const command of [
    "management::local_id::get_local_mcp_id",
    "management::local_id::set_local_mcp_id",
    "management::management_script_choices",
    "mcp_notification::notify_mcp_approval",
  ]) {
    const entry = rows.find(line => line.split("|")[4].includes("`" + command + "`"));
    expect(entry?.split("|")[2].trim(), command).toBe("仅桌面");
  }
});

it("keeps the management modules and the desktop map in sync", () => {
  const actions = Array.from(read("src-tauri/src/management/catalog.rs")
    .matchAll(/^\s*"([\w.]+)"\s*,\s*"[^"]+"\s*,\s*(?:Read|Routine|Review|Private)\s*,/gm), m => m[1]);
  const patterns = column(2);
  const matches = (name, pattern) => pattern.endsWith(".*")
    ? name.startsWith(pattern.slice(0, -1)) : name === pattern;
  expect(actions.length).toBeGreaterThan(0);
  expect(actions.filter(name => !patterns.some(pattern => matches(name, pattern)))).toEqual([]);
  expect(patterns.filter(pattern => !actions.some(name => matches(name, pattern)))).toEqual([]);
});
