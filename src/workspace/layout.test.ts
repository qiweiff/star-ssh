import { describe, expect, it } from "vitest";
import {
  activatePanel,
  activePanelKey,
  defaultLayout,
  expandedFileSide,
  hideScriptLibrary,
  orderKey,
  panelsOnSide,
  placePanel,
  removePanel,
  selectWorkspaceSystemPage,
  selectWorkspaceView,
  showScriptLibrary,
  showWorkspaceEditor,
} from "./layout";
import { decodeLayout, encodeLayout } from "./layoutStorage";

const tab = "tab-2";
const panes = ["pane-2", "pane-3"];
const docs = { kind: "files", id: "file-3" } as const;
const dock = { kind: "dock", id: "tmux" } as const;

describe("workspace layout", () => {
  it("opens scripts on the requested terminal without replacing the other side or persisting the popup", () => {
    const editing = showWorkspaceEditor(defaultLayout, "expanded");
    const next = showScriptLibrary({ ...editing, fullscreen: "right" }, "pane-3");
    expect(next.active).toEqual({ right: "pane-3" });
    expect(next.fullscreen).toBe("right");
    expect(next.navigation).toMatchObject({ editor: "split", scriptPaneId: "pane-3" });
    expect(next.docks).toEqual(defaultLayout.docks);
    expect(decodeLayout(encodeLayout({ [tab]: next }))[tab].navigation.scriptPaneId).toBeUndefined();
    const left = showScriptLibrary({ ...next, leftPaneIds: ["pane-2"] }, "pane-2");
    expect(left.active).toEqual({ left: "pane-2", right: "pane-3" });
    expect(hideScriptLibrary(left, "pane-3")).toBe(left);
    expect(hideScriptLibrary(left, "pane-2").navigation.scriptPaneId).toBeUndefined();
  });

  it("ignores obsolete script panels in saved workspaces", () => {
    const saved = { ...defaultLayout, docks: { left: ["tmux", "scripts"], right: [] }, active: { left: "scripts" } };
    const restored = decodeLayout({ [tab]: saved })[tab];
    expect(restored.docks.left).toEqual(["tmux"]);
    expect(activePanelKey(restored, "left", panelsOnSide(restored, panes, "left"), tab, "pane-2", panes)).toBe("files");
  });

  it("reveals new bottom panels and keeps editor state local to the current SSH tab", () => {
    const editing = showWorkspaceEditor(defaultLayout, "expanded");
    expect(activatePanel(editing, "right", panes[0]).navigation.editor).toBe("split");
    expect(activatePanel(editing, "left", "files").navigation.editor).toBe("expanded");
    const full = showWorkspaceEditor(editing, "focus");
    expect(activatePanel(full, "left", "files").navigation.editor).toBe("split");
    expect(decodeLayout(encodeLayout({ tab: full })).tab.navigation.editor).toBeUndefined();
    const mirrored = showWorkspaceEditor({ ...editing, fileSide: "right", fullscreen: "right" }, "expanded");
    expect(mirrored.fullscreen).toBeUndefined();
    expect(activatePanel(mirrored, "left", panes[0]).navigation.editor).toBe("split");
  });

  it("remembers the page just left through the menu, even after revisiting an already open page", () => {
    const docker = selectWorkspaceView(defaultLayout, "docker");
    const processes = selectWorkspaceView(docker, "processes");
    const revisited = selectWorkspaceView(processes, "docker");
    const split = selectWorkspaceView(revisited, "workspace");
    expect(split.navigation).toEqual({ ...defaultLayout.navigation, opened: ["docker", "processes"], previousPage: "docker" });
    expect(selectWorkspaceView(split, "workspace")).toBe(split);
    expect(activatePanel(split, "right", panes[0]).navigation).toBe(split.navigation);
    expect(defaultLayout.navigation).toEqual({ view: "workspace", systemPage: "ssh-management", opened: [] });
  });

  it("opens management tabs in System and returns to the selected tab after visiting the workspace", () => {
    let layout = selectWorkspaceView(defaultLayout, "docker");
    for (const systemPage of ["server-settings", "cron", "hosts", "environment"] as const) {
      layout = selectWorkspaceSystemPage(layout, systemPage);
      expect(layout.navigation).toEqual({ view: "system", opened: ["docker", "system"], previousPage: "docker", systemPage });
      expect(layout.docks).toBe(defaultLayout.docks);
      expect(selectWorkspaceSystemPage(layout, systemPage)).toBe(layout);
    }
    const workspace = activatePanel(layout, "right", panes[0]);
    expect(workspace.navigation.previousPage).toBe("system");
    expect(selectWorkspaceView(workspace, "system").navigation.systemPage).toBe("environment");
  });

  it("updates the return destination when opening a terminal, file or dock panel from another page", () => {
    const terminal = activatePanel(selectWorkspaceView(defaultLayout, "docker"), "right", panes[1]);
    expect(terminal.navigation).toMatchObject({ view: "workspace", previousPage: "docker" });
    const file = placePanel(selectWorkspaceView(terminal, "site-certs"), tab, panes, docs, "left");
    expect(file.navigation).toMatchObject({ view: "workspace", previousPage: "site-certs" });
    const shortcut = placePanel(selectWorkspaceView(file, "system"), tab, panes, dock, "left");
    expect(shortcut.navigation).toMatchObject({ view: "workspace", previousPage: "system" });
  });

  it("moves membership, active key, fullscreen and mixed order together", () => {
    let layout = placePanel(defaultLayout, tab, panes, dock, "left");
    layout = placePanel(layout, tab, panes, docs, "left", {});
    layout = {
      ...layout,
      fullscreen: "left",
      expandedFile: "files:file-3",
      titles: { "files:file-3": "存档" },
    };
    layout = placePanel(layout, tab, panes, docs, "right", { targetKey: "terminal:pane-2" });
    expect(expandedFileSide(layout)).toBe("right");
    expect(layout.fullscreen).toBeUndefined();
    expect(layout.active).toEqual({ right: "files:file-3" });
    expect(panelsOnSide(layout, panes, "right").map(orderKey)).toEqual([
      "files:file-3",
      "terminal:pane-2",
      "terminal:pane-3",
    ]);
    expect(panelsOnSide(layout, panes, "left").map(orderKey)).toEqual(["files", "dock:tmux"]);
    layout = removePanel(layout, tab, docs);
    expect(layout.expandedFile).toBeUndefined();
    expect(layout.active.right).toBeUndefined();
    expect(layout.titles).toEqual({});
    expect(layout.order.right).toEqual(["terminal:pane-2", "terminal:pane-3"]);
  });

  it("keeps right-hand dock keys distinct and restores the active terminal fallback", () => {
    const layout = activatePanel(placePanel(defaultLayout, tab, panes, dock, "right"), "right", "removed");
    const ordered = panelsOnSide({ ...layout, order: { right: ["dock:tmux"] } }, panes, "right");
    expect(orderKey(ordered[0])).toBe("dock:tmux");
    expect(activePanelKey(layout, "right", ordered, tab, "pane-3", panes)).toBe("pane-2");
    expect(placePanel(layout, tab, panes, dock, "right").active.right).toBe("dock:tmux:tab-2");
  });

  it("stores each tab independently and reloads only connection-scoped file paths", () => {
    const key = "files:file-3";
    const snapshot = {
      connectionKey: "server", path: "/var/log", pathInput: "/var/log", manualLoadEnabled: true,
      loaded: true, files: [], selectedPaths: ["/var/log/item"], expandedRowKeys: [], lastSelectedPath: null,
    };
    const layout = {
      ...placePanel(placePanel(defaultLayout, tab, panes, dock, "left"), tab, panes, docs, "left"),
      expandedFile: key,
      titles: { [key]: "日志" },
      snapshots: { [key]: snapshot },
    };
    const stored = encodeLayout({ [tab]: layout, "tab-20": { ...defaultLayout, titles: { files: "另一台服务器" } } });
    expect(stored[tab]).not.toHaveProperty("navigation");
    expect(stored[tab].snapshots[key]).toEqual({
      connectionKey: "server", path: "/var/log", pathInput: "/var/log", manualLoadEnabled: true,
    });
    const restored = decodeLayout(JSON.parse(JSON.stringify(stored)));
    expect(restored[tab]).toEqual({
      ...layout, snapshots: { [key]: { ...snapshot, loaded: false, selectedPaths: [] } },
    });
    expect(restored["tab-20"].titles).toEqual({ files: "另一台服务器" });
    expect(snapshot.loaded).toBe(true);
  });

  it("ignores unscoped file paths and unsupported layouts", () => {
    const layout = { ...defaultLayout, snapshots: { files: { path: "/tmp", pathInput: "/tmp", manualLoadEnabled: true } } };
    expect(decodeLayout({ [tab]: layout })[tab].snapshots).toEqual({});
    expect(decodeLayout({ leftDockPanelsByTabId: { [tab]: ["scripts"] } })).toEqual({});
  });
});
