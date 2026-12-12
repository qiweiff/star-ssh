import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { idleInterval, pollInterval, SyncScheduler } from "./syncScheduler";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
});
afterEach(() => vi.useRealTimers());
describe("foreground configuration synchronization", () => {
  it("requires user input even when the application has been brought to the foreground", async () => {
    const run = vi.fn(async () => {});
    const clock = new SyncScheduler(run);
    clock.enable(true);
    clock.focus(true);
    await vi.advanceTimersByTimeAsync(idleInterval);
    expect(run).not.toHaveBeenCalled();
    clock.activity();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    clock.focus(false);
    await vi.advanceTimersByTimeAsync(idleInterval);
    clock.focus(true);
    await vi.advanceTimersByTimeAsync(pollInterval);
    expect(run).toHaveBeenCalledTimes(1);
  });
  it("polls every minute during input without postponing checks, then sleeps until activity", async () => {
    const run = vi.fn(async () => {});
    const clock = new SyncScheduler(run);
    clock.focus(true);
    clock.activity();
    clock.enable(true);
    await vi.advanceTimersByTimeAsync(0);
    for (let n = 0; n < 6; n++) {
      await vi.advanceTimersByTimeAsync(10_000);
      clock.activity();
    }
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(idleInterval * 2);
    const idleCount = run.mock.calls.length;
    await vi.advanceTimersByTimeAsync(pollInterval * 3);
    expect(run).toHaveBeenCalledTimes(idleCount);
    clock.activity();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(idleCount + 1);
  });
  it("batches saves, pauses while blurred or offline, and flushes on return", async () => {
    const run = vi.fn(async () => {});
    const clock = new SyncScheduler(run);
    clock.focus(true);
    clock.activity();
    clock.enable(true);
    await vi.advanceTimersByTimeAsync(0);
    clock.dirty();
    clock.dirty();
    await vi.advanceTimersByTimeAsync(1999);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    clock.focus(false);
    clock.dirty();
    await vi.advanceTimersByTimeAsync(pollInterval * 3);
    expect(run).toHaveBeenCalledTimes(2);
    clock.network(false);
    clock.focus(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledTimes(2);
    clock.network(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(3);
  });
  it("coalesces manual and timed work and keeps edits made in flight", async () => {
    let finish!: () => void;
    const run = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const clock = new SyncScheduler(run);
    clock.focus(true);
    clock.activity();
    clock.enable(true);
    const first = clock.run();
    expect(clock.run()).toBe(first);
    await vi.advanceTimersByTimeAsync(0);
    clock.dirty();
    await vi.advanceTimersByTimeAsync(2500);
    expect(run).toHaveBeenCalledTimes(1);
    finish();
    await first;
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(2);
    clock.enable(false);
    finish();
    await vi.advanceTimersByTimeAsync(idleInterval);
    expect(run).toHaveBeenCalledTimes(2);
  });
});
