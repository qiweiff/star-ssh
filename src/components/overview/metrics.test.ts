import { describe, expect, it } from "vitest";
import { appendSample, cpuUsage, rateSeries, type OverviewSample } from "./metrics";

function sample(uptime: number): OverviewSample {
  return {
    uptime,
    cpu: { count: 2, total: 200, idle: 90, user: 50, system: 40, wait: 20 },
    load: { oneMinute: 1, fiveMinutes: 2, fifteenMinutes: 3 },
    memory: { total: 2048, available: 1024, free: 768, cache: 256, swapTotal: 0, swapFree: 0 },
    networks: [{ name: "eth0", txBytes: 1100, rxBytes: 1500 }],
    disks: [{ name: "sda", readBytes: 2000, writeBytes: 1000, operations: 100, millis: 500 }],
  };
}

describe("overview counters", () => {
  it("uses the difference in ticks, including I/O wait as idle, and skips missing or reset baselines", () => {
    const prev = sample(1).cpu;
    const cpu = { count: 2, total: 300, idle: 130, user: 85, system: 55, wait: 30 };
    expect(cpuUsage(prev, cpu)).toEqual({ used: 50, user: 35, system: 15, wait: 10 });
    expect(cpuUsage(cpu, prev)).toBeUndefined();
    expect(cpuUsage(prev, { ...cpu, count: 4 })).toBeUndefined();
    expect(cpuUsage(undefined, cpu)).toBeUndefined();
  });

  it("uses elapsed time, not the configured refresh interval, even across device changes", () => {
    const a = sample(10);
    const b = sample(12.5);
    a.networks.push({ name: "eth1", txBytes: 1000, rxBytes: 500 });
    b.networks = [
      { name: "eth1", txBytes: 1500, rxBytes: 1500 },
      { name: "eth0", txBytes: 60, rxBytes: 80 },
      { name: "new", txBytes: 99000, rxBytes: 99000 },
    ];
    expect(rateSeries([a, b], "networks", "")[0]).toMatchObject({ first: 200, second: 400 });
    expect(rateSeries([a, b], "networks", "eth0")).toEqual([null]);
    expect(rateSeries([a, b], "networks", "new")).toEqual([null]);
  });

  it("skips stacked drives in totals and weights average latency by completed requests", () => {
    const a = sample(30);
    const b = sample(32);
    a.disks.push({ ...a.disks[0], name: "dm-0", stacked: true }, { ...a.disks[0], name: "sdb" });
    b.disks = [
      { name: "sda", readBytes: 5000, writeBytes: 1500, operations: 180, millis: 660 },
      { name: "sdb", readBytes: 3000, writeBytes: 1100, operations: 120, millis: 600 },
      { name: "dm-0", readBytes: 3000, writeBytes: 1500, operations: 115, millis: 530, stacked: true },
    ];
    expect(rateSeries([a, b], "disks", "")[0]).toEqual({ age: 0, first: 2000, second: 300, iops: 50, latency: 2.6 });
    expect(rateSeries([a, b], "disks", "dm-0")[0]).toMatchObject({ first: 500, second: 250, latency: 2 });
    expect(rateSeries([b, { ...b, uptime: 34 }], "disks", "")[0]?.latency).toBeUndefined();
  });

  it("keeps a minute in memory with one baseline and clears it after reboot or a long pause", () => {
    const history = Array.from({ length: 90 }, (_, i) => sample(i + 1)).reduce(appendSample, [] as OverviewSample[]);
    const points = rateSeries(history, "networks", "");
    expect(history).toHaveLength(62);
    expect(points[0]?.age).toBe(60);
    expect(points[points.length - 1]?.age).toBe(0);
    expect(appendSample(history, sample(1))).toHaveLength(1);
    expect(appendSample(history, sample(180))).toHaveLength(1);
  });

  it("keeps recent points but leaves a gap when the overview was hidden", () => {
    const samples = [sample(1), sample(4), { ...sample(20), baseline: true }, sample(20.5)];
    expect(rateSeries(samples, "networks", "").map((p) => p?.age)).toEqual([16.5, undefined, 0]);
  });
});
