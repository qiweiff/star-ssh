import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emit } from "@tauri-apps/api/event";
import { hookDriver } from "../test/hookDriver";
import { resolveTheme } from "../theme/palettes";
import { useWindowControls } from "./useWindowControls";

vi.mock("react", async () => (await import("../test/hookDriver")).hookDriver.react);
vi.mock("@tauri-apps/api/event", () => ({ emit: vi.fn(async () => {}) }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {} }),
}));
vi.mock("../utils/appStorage", () => ({ readStoredValue: () => "paper" }));

const modal = { confirm: vi.fn() } as unknown as Parameters<typeof useWindowControls>[0];
const render = (drafts = new Set<string>()) => hookDriver.render(() => useWindowControls(modal, vi.fn(), drafts));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("document", { hidden: false });
  vi.stubGlobal("requestAnimationFrame", (draw: () => void) => setTimeout(draw, 16));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
});

afterEach(() => {
  hookDriver.reset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

it("warns about drafts created after the window opened", () => {
  const drafts = new Set<string>();
  const frame = render(drafts);
  drafts.add("tab-1");
  frame.onClose();
  expect(modal.confirm).toHaveBeenCalledWith(expect.objectContaining({ okText: "放弃修改并关闭" }));
});

it("allows a themed frame to paint before revealing the workspace once", () => {
  render();
  vi.advanceTimersByTime(16);
  expect(emit).not.toHaveBeenCalled();
  render();
  vi.advanceTimersByTime(16);
  expect(emit).toHaveBeenCalledExactlyOnceWith("workbench-ready", resolveTheme("paper").colors.bg);
  vi.runAllTimers();
  expect(emit).toHaveBeenCalledTimes(1);
});

it("does not wait for animation frames in a hidden document", () => {
  vi.stubGlobal("document", { hidden: true });
  render();
  expect(emit).toHaveBeenCalledExactlyOnceWith("workbench-ready", resolveTheme("paper").colors.bg);
});

it("still reveals the window if a visible WebView stops producing frames", () => {
  vi.stubGlobal("requestAnimationFrame", () => 1);
  render();
  vi.advanceTimersByTime(200);
  expect(emit).toHaveBeenCalledTimes(1);
});

it("cancels the pending reveal on unmount", () => {
  render();
  vi.advanceTimersByTime(16);
  hookDriver.reset();
  vi.runAllTimers();
  expect(emit).not.toHaveBeenCalled();
});
