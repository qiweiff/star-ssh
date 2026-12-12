import { describe, expect, it } from "vitest";
import {
  activatePanel,
  activePanelKey,
  defaultLayout,
  expandedFileSide,
  orderKey,
  panelsOnSide,
  placePanel,
  removePanel,
  selectWorkspaceSystemPage,
  selectWorkspaceView,
} from "./layout";
import { decodeLayout, encodeLayout } from "./layoutStorage";

const tab = "tab-2";
const panes = ["pane-2", "pane-3"];
const docs = { kind: "files", id: "file-3" } as const;
const dock = { kind: "dock", id: "scripts" } as const;

describe("workspace layout", () => {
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
    for (const systemPage of ["cron", "hosts", "environment"] as const) {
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
    expect(panelsOnSide(layout, panes, "left").map(orderKey)).toEqual(["files", "dock:scripts"]);
    layout = removePanel(layout, tab, docs);
    expect(layout.expandedFile).toBeUndefined();
    expect(layout.active.right).toBeUndefined();
    expect(layout.titles).toEqual({});
    expect(layout.order.right).toEqual(["terminal:pane-2", "terminal:pane-3"]);
  });

  it("keeps right-hand dock keys distinct and restores the active terminal fallback", () => {
    const layout = activatePanel(placePanel(defaultLayout, tab, panes, dock, "right"), "right", "removed");
    const ordered = panelsOnSide({ ...layout, order: { right: ["dock:scripts"] } }, panes, "right");
    expect(orderKey(ordered[0])).toBe("dock:scripts");
    expect(activePanelKey(layout, "right", ordered, tab, "pane-3", panes)).toBe("pane-2");
    expect(placePanel(layout, tab, panes, dock, "right").active.right).toBe("dock:scripts:tab-2");
  });

  it("round-trips old layouts and writes path-only snapshots in the existing format", () => {
    const key = "tab-2:files:file-9";
    const disk = {
      leftDockPanelsByTabId: { "tab-2": ["scripts", "retired-panel"] },
      fileWorkspaceSidesByTabId: { "tab-2": "right" },
      extraFilePanelsByTabId: { "tab-2": [{ id: "file-9", side: "left" }] },
      expandedFilePanelKeysByTabId: { "tab-2": "files:file-9" },
      leftActiveKeys: { "tab-2": "files:file-9" },
      workspaceTabTitlesByKey: { [key]: "日志", "tab-20:files": "另一台服务器" },
      fileManagerSnapshots: { [key]: { path: "/var/log", pathInput: "/var/log", manualLoadEnabled: true } },
    };
    const layouts = decodeLayout(disk);
    expect(layouts[tab].docks.left).toEqual(["scripts"]);
    expect(layouts[tab].titles).toEqual({ "files:file-9": "日志" });
    expect(layouts["tab-20"].titles).toEqual({ files: "另一台服务器" });
    const snapshot = layouts[tab].snapshots["files:file-9"];
    snapshot.selectedPaths = ["/var/log/old"];
    snapshot.loaded = true;
    const stored = encodeLayout(layouts);
    expect(stored.expandedFilePanelSidesByTabId[tab]).toBe("left");
    expect(stored.fileManagerSnapshots[key]).toMatchObject({
      path: "/var/log",
      files: [],
      selectedPaths: [],
      loaded: false,
    });
    expect(decodeLayout(stored)[tab]).toEqual({
      ...layouts[tab],
      snapshots: { "files:file-9": stored.fileManagerSnapshots[key] },
    });
    expect(snapshot.loaded).toBe(true);
  });

  it("restores legacy workspace tabs without reopening pages moved to the sidebar", () => {
    const layout = decodeLayout({
      leftDockPanelsByTabId: { [tab]: ["ssh-management", "scripts", "system", "cron", "environment"] },
      rightDockPanelsByTabId: { [tab]: ["processes", "docker", "port-forwards", "site-certs", "hosts"] },
      leftActiveKeys: { [tab]: "cron" },
      rightActiveKeys: { [tab]: `dock:hosts:${tab}` },
      workspaceOrdersByTabId: {
        [tab]: {
          left: ["dock:ssh-management", "dock:cron", "dock:scripts", "dock:environment"],
          right: ["dock:docker", "dock:hosts", "terminal:pane-3"],
        },
      },
      workspaceTabTitlesByKey: {
        [`${tab}:dock:docker`]: "容器",
        [`${tab}:dock:environment`]: "变量",
        [`${tab}:dock:scripts`]: "常用脚本",
      },
    })[tab];
    expect(layout.docks).toEqual({ left: ["scripts"], right: [] });
    expect(layout.active).toEqual({ left: undefined, right: undefined });
    expect(layout.order).toEqual({ left: ["dock:scripts"], right: ["terminal:pane-3"] });
    expect(layout.titles).toEqual({ "dock:scripts": "常用脚本" });
    const right = panelsOnSide(layout, panes, "right");
    expect(activePanelKey(layout, "right", right, tab, "pane-3", panes)).toBe("pane-3");
  });
});
