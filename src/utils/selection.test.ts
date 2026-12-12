import { describe, expect, it } from "vitest";
import { clickSelection, rangeSelection } from "./selection";

const items = [
  { path: "/a" },
  { path: "/b" },
  { path: "/c" },
  { path: "/d" },
];

describe("rangeSelection", () => {
  it("selects the inclusive range between two visible items", () => {
    expect(rangeSelection(items, "/b", "/d")).toEqual(["/b", "/c", "/d"]);
    expect(rangeSelection(items, "/d", "/b")).toEqual(["/b", "/c", "/d"]);
  });

  it("falls back to the clicked path when the anchor is gone", () => {
    expect(rangeSelection(items, "/missing", "/c")).toEqual(["/c"]);
  });
});

describe("clickSelection", () => {
  it("replaces the selection on a plain click", () => {
    expect(clickSelection(items, ["/a", "/c"], "/c", "/b", {
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
    })).toEqual({
      selectedPaths: ["/b"],
      lastSelectedPath: "/b",
    });
  });

  it("toggles the clicked path with ctrl or meta", () => {
    expect(clickSelection(items, ["/a"], "/a", "/c", {
      shiftKey: false,
      ctrlKey: true,
      metaKey: false,
    })).toEqual({
      selectedPaths: ["/a", "/c"],
      lastSelectedPath: "/c",
    });
    expect(clickSelection(items, ["/a", "/c"], "/c", "/a", {
      shiftKey: false,
      ctrlKey: false,
      metaKey: true,
    })).toEqual({
      selectedPaths: ["/c"],
      lastSelectedPath: "/a",
    });
  });

  it("keeps the shift anchor while selecting the visible range", () => {
    expect(clickSelection(items, ["/b"], "/b", "/d", {
      shiftKey: true,
      ctrlKey: false,
      metaKey: false,
    })).toEqual({
      selectedPaths: ["/b", "/c", "/d"],
      lastSelectedPath: "/b",
    });
  });
});
