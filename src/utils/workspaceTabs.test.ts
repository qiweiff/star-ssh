import { describe, expect, it } from "vitest";
import {
  clampWorkspaceFilePanelWidth,
  isWorkspaceAddKey,
  scriptTargetTerminalPaneId,
  WORKSPACE_SIDEBAR_SYSTEM_KEYS,
  WORKSPACE_SIDEBAR_TOOL_KEYS,
  workspaceAddMenuItems,
  workspaceFullscreenAfterOpeningSide,
  workspaceFullscreenAtPosition,
  workspaceSplitWidths,
} from "./workspaceTabs";

describe("workspaceAddMenuItems", () => {
  it("keeps scripts as the second left primary item", () => {
    const items = workspaceAddMenuItems("left");
    expect(items[0]).toMatchObject({ key: "files" });
    expect(items[1]).toMatchObject({ key: "scripts" });
  });

  it("keeps scripts below the divider on the right", () => {
    const items = workspaceAddMenuItems("right");
    const divider = items.findIndex((item) => "type" in item);
    const scripts = items.findIndex((item) => "key" in item && item.key === "scripts");
    expect(scripts).toBeGreaterThan(divider);
  });

  it("reserves the sidebar pages for the sidebar on both sides", () => {
    expect(WORKSPACE_SIDEBAR_SYSTEM_KEYS).toEqual(["ssh-management", "server-settings", "cron", "hosts", "environment"]);
    expect(isWorkspaceAddKey("system")).toBe(false);
    expect(WORKSPACE_SIDEBAR_TOOL_KEYS[0]).toBe("overview");
    expect(WORKSPACE_SIDEBAR_TOOL_KEYS.indexOf("app-store")).toBe(WORKSPACE_SIDEBAR_TOOL_KEYS.indexOf("programs") + 1);
    expect(WORKSPACE_SIDEBAR_TOOL_KEYS.indexOf("clusters")).toBe(WORKSPACE_SIDEBAR_TOOL_KEYS.indexOf("app-store") + 1);
    const sidebarKeys: string[] = [...WORKSPACE_SIDEBAR_TOOL_KEYS, ...WORKSPACE_SIDEBAR_SYSTEM_KEYS];
    for (const side of ["left", "right"] as const) {
      const keys = workspaceAddMenuItems(side).flatMap((item) => "key" in item ? [item.key] : []);
      expect(keys).toContain("terminal");
      expect(keys.every((key) => !sidebarKeys.includes(key))).toBe(true);
    }
    expect(sidebarKeys.some(isWorkspaceAddKey)).toBe(false);
  });
});

describe("workspaceSplitWidths", () => {
  it("assigns the preferred width to the file side and leaves room for the other panel", () => {
    const split = workspaceSplitWidths("left", true, 300, 420);
    expect(split.left).toContain("var(--file-panel-width, 960px)");
    expect(split.left).toContain("calc(100% - 428px)");
    expect(split.right).toContain("max(420px,");
    const reversed = workspaceSplitWidths("right", false, 420, 300);
    expect(reversed.right).toContain("var(--file-panel-width, 320px)");
    expect(reversed.left).toContain("max(420px,");
  });
});

describe("workspaceFullscreenAtPosition", () => {
  it.each([[-10, "right"], [24, "right"], [25, undefined], [975, undefined], [976, "left"], [1010, "left"]])(
    "resolves the visible side at position %d",
    (position, expected) => expect(workspaceFullscreenAtPosition(position, 1000)).toBe(expected),
  );
});

describe("workspaceFullscreenAfterOpeningSide", () => {
  it("keeps fullscreen when a tab opens on the visible side", () => {
    expect(workspaceFullscreenAfterOpeningSide("right", "right")).toBe("right");
  });

  it("exits fullscreen when a tab opens on the hidden side", () => {
    expect(
      workspaceFullscreenAfterOpeningSide("right", "left"),
    ).toBeUndefined();
  });

  it("does not enter fullscreen from a split layout", () => {
    expect(
      workspaceFullscreenAfterOpeningSide(undefined, "left"),
    ).toBeUndefined();
  });
});

describe("clampWorkspaceFilePanelWidth", () => {
  it("reserves the other panel minimum width", () => {
    expect(clampWorkspaceFilePanelWidth(900, 1000, "left", 300, 420)).toBe(572);
  });
});

describe("scriptTargetTerminalPaneId", () => {
  const terminalPaneIds = ["terminal-left", "terminal-right"];

  it("targets the visible terminal opposite a left-side script library", () => {
    expect(
      scriptTargetTerminalPaneId(
        "left",
        "scripts",
        "terminal-right",
        terminalPaneIds,
      ),
    ).toBe("terminal-right");
  });

  it("targets the visible terminal opposite a right-side script library", () => {
    expect(
      scriptTargetTerminalPaneId(
        "right",
        "terminal-left",
        "dock:scripts:tab-1",
        terminalPaneIds,
      ),
    ).toBe("terminal-left");
  });

  it("does not fall back to another terminal when the visible tab is not a terminal", () => {
    expect(
      scriptTargetTerminalPaneId(
        "left",
        "scripts",
        "dock:docker:tab-1",
        terminalPaneIds,
      ),
    ).toBeNull();
  });
});
