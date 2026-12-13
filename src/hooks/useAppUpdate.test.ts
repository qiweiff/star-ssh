import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hookDriver } from "../test/hookDriver";
import { useAppUpdate } from "./useAppUpdate";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("react", async () => (await import("../test/hookDriver")).hookDriver.react);
vi.mock("@tauri-apps/api/core", () => ({ invoke, Channel: class {} }));

const ready = { status: "ready", version: "1.2.3" };
const render = (autoDownloadUpdates = true, notifyAppUpdates = true) =>
  hookDriver.render(() => useAppUpdate({ autoDownloadUpdates, notifyAppUpdates }, false, vi.fn()));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 12, 23, 59, 59));
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", new EventTarget());
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) });
});

afterEach(() => {
  hookDriver.reset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  invoke.mockReset();
});

it("checks once per local calendar day, including after sleep, and stops when disabled", async () => {
  invoke.mockResolvedValue({ status: "current" });
  render(false);
  expect(invoke).not.toHaveBeenCalled();
  render();
  await Promise.resolve();
  render();
  await vi.advanceTimersByTimeAsync(1000);
  render();
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(invoke.mock.calls[0][1].day).not.toBe(invoke.mock.calls[1][1].day);
  window.dispatchEvent(new Event("focus"));
  expect(invoke).toHaveBeenCalledTimes(2);
  vi.setSystemTime(new Date(2026, 11, 15, 9));
  document.dispatchEvent(new Event("visibilitychange"));
  await Promise.resolve();
  expect(invoke).toHaveBeenCalledTimes(3);
  render(false);
  await vi.advanceTimersByTimeAsync(86_400_000);
  window.dispatchEvent(new Event("focus"));
  expect(invoke).toHaveBeenCalledTimes(3);
  await render(false).check();
  expect(invoke).toHaveBeenLastCalledWith("check_app_update", expect.objectContaining({ automatic: false }));
  render();
  expect(invoke).toHaveBeenCalledTimes(4);
  hookDriver.reset();
  expect(vi.getTimerCount()).toBe(0);
});

it("catches up once when an in-flight request crosses midnight", async () => {
  let finish!: () => void;
  invoke.mockReturnValueOnce(new Promise((resolve) => {
    finish = () => resolve({ status: "current" });
  })).mockResolvedValue({ status: "current" });
  render();
  await vi.advanceTimersByTimeAsync(3000);
  expect(invoke).toHaveBeenCalledOnce();
  finish();
  await Promise.resolve();
  render();
  await Promise.resolve();
  render();
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(invoke.mock.calls[0][1].day).not.toBe(invoke.mock.calls[1][1].day);
});

it("keeps a deferred, verified update installable when the next automatic check fails", async () => {
  invoke.mockResolvedValueOnce(ready).mockRejectedValueOnce("offline");
  render();
  await Promise.resolve();
  render().defer();
  render();
  await vi.advanceTimersByTimeAsync(1000);
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(render()).toMatchObject({ state: ready, newVersion: ready.version, prompt: false });
  render().confirm();
  expect(render().prompt).toBe(true);
});

it("keeps a discovered version marked if its download is interrupted", async () => {
  invoke.mockImplementationOnce(async (_, { progress }) => {
    progress.onmessage({ version: ready.version, percent: 48 });
    throw new Error("offline");
  });
  render();
  await Promise.resolve();
  expect(render()).toMatchObject({ state: { status: "error" }, newVersion: ready.version, prompt: false });
});

it("retains badges after Later and across restarts, and reminds again only for a newer version", async () => {
  invoke.mockResolvedValue(ready);
  render();
  await Promise.resolve();
  expect(render().prompt).toBe(true);
  render().defer();
  expect(render()).toMatchObject({ prompt: false, newVersion: ready.version });
  hookDriver.reset();
  render();
  await Promise.resolve();
  expect(render()).toMatchObject({ prompt: false, newVersion: ready.version });
  invoke.mockResolvedValue({ status: "ready", version: "1.3.0" });
  await vi.advanceTimersByTimeAsync(1000);
  expect(render()).toMatchObject({ prompt: true, newVersion: "1.3.0" });
});

it("respects a reminder opt-out during download without hiding the update or blocking manual confirmation", async () => {
  let resolve!: (result: typeof ready) => void;
  invoke.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
  render();
  const { progress } = invoke.mock.calls[0][1];
  progress.onmessage({ version: ready.version, percent: 25 });
  expect(render(true, false)).toMatchObject({ prompt: false, newVersion: ready.version });
  resolve(ready);
  await Promise.resolve();
  expect(render(true, false)).toMatchObject({ prompt: false, newVersion: ready.version });
  render(true, false).confirm();
  expect(render(true, false).prompt).toBe(true);
  expect(invoke).toHaveBeenCalledOnce();
});

it("does not show an unsolicited dialog after a manual check with reminders disabled", async () => {
  invoke.mockResolvedValue(ready);
  await render(false, false).check();
  expect(render(false, false)).toMatchObject({ state: ready, prompt: false, newVersion: ready.version });
});

it("also marks a manually discovered release and clears both indicators when current", async () => {
  invoke.mockResolvedValueOnce({ status: "available", version: "1.2.3" }).mockResolvedValueOnce({ status: "current" });
  await render(false, false).check();
  expect(render(false, false)).toMatchObject({ prompt: false, newVersion: "1.2.3" });
  await render(false, false).check();
  expect(render(false, false).newVersion).toBeUndefined();
});
