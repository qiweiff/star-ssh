import { expect, it } from "vitest";
import { isWorkspacePanelActive } from "./workspaceActivity";
it("pauses panels hidden by root tabs, side tabs, fullscreen, or expanded files", () => {
  const base = {
    rootActive: true,
    side: "left" as const,
    key: "processes",
    activeKey: "processes",
    expandedSide: "left" as const,
  };
  expect(isWorkspacePanelActive(base)).toBe(true);
  expect(isWorkspacePanelActive({ ...base, rootActive: false })).toBe(false);
  expect(isWorkspacePanelActive({ ...base, activeKey: "files" })).toBe(false);
  expect(isWorkspacePanelActive({ ...base, fullscreenSide: "right" })).toBe(
    false,
  );
  expect(isWorkspacePanelActive({ ...base, expandedKey: "files" })).toBe(false);
  expect(isWorkspacePanelActive({ ...base, side: "right", expandedKey: "files", fullscreenSide: "right" })).toBe(true);
});
