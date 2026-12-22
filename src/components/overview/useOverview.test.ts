import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hookDriver } from "../../test/hookDriver";
import type { ConnectionPayload } from "../../types";
import { useOverview } from "./useOverview";

const invoke = vi.hoisted(() => vi.fn());
let visible = true;
vi.mock("react", async () => (await import("../../test/hookDriver")).hookDriver.react);
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../../utils/workspaceActivity", () => ({ useWorkspaceVisible: () => visible }));

const connection = {} as ConnectionPayload;
const render = (ms = 3000) => hookDriver.render(() => useOverview(connection, ms));
beforeEach(() => {
  visible = true;
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
  invoke.mockImplementation(async (_, { details }) => ({
    uptime: performance.now() / 1000,
    details: details ? { hostname: "test" } : undefined,
  }));
});

afterEach(() => {
  hookDriver.reset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  invoke.mockReset();
});

it("warms up in half a second and refreshes slower metadata every 30 seconds or on demand", async () => {
  render();
  await vi.advanceTimersByTimeAsync(500);
  expect(invoke.mock.calls.map(([, args]) => args.details)).toEqual([true, false]);
  await vi.advanceTimersByTimeAsync(29_999);
  expect(invoke.mock.calls.filter(([, args]) => args.details)).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(invoke.mock.calls.filter(([, args]) => args.details)).toHaveLength(2);
  expect(render().details?.hostname).toBe("test");
  render().refresh();
  await vi.advanceTimersByTimeAsync(1);
  expect(invoke.mock.calls.filter(([, args]) => args.details)).toHaveLength(3);
});

it("stops on hidden workspaces and discards an outstanding response before resuming", async () => {
  let resolve!: (data: object) => void;
  invoke.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
  render();
  await vi.advanceTimersByTimeAsync(10000);
  render().refresh();
  expect(invoke).toHaveBeenCalledTimes(1);
  visible = false;
  render();
  await vi.advanceTimersByTimeAsync(10000);
  visible = true;
  render();
  await vi.advanceTimersByTimeAsync(100);
  expect(invoke).toHaveBeenCalledTimes(1);
  resolve({ uptime: 5 });
  await vi.advanceTimersByTimeAsync(10);
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(render().history).toHaveLength(1);
  expect(render().history[0].uptime).toBeGreaterThan(20);
  visible = false;
  render();
  await vi.advanceTimersByTimeAsync(30000);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("backs off on failures, then takes a fresh baseline and follows the selected interval", async () => {
  invoke.mockRejectedValueOnce(new Error("offline"));
  render(1000);
  await vi.advanceTimersByTimeAsync(4999);
  expect(render(1000).error).toContain("offline");
  expect(invoke).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1501);
  expect(render(1000).error).toBeUndefined();
  expect(render(1000).history).toHaveLength(3);
  render(10000);
  await vi.advanceTimersByTimeAsync(9999);
  expect(invoke).toHaveBeenCalledTimes(5);
  await vi.advanceTimersByTimeAsync(1);
  expect(invoke).toHaveBeenCalledTimes(6);
});
