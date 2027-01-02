import { getLocale, tr } from "../../i18n";
import type { RemoteDiskInfo, RemoteSystemInfo } from "../../types";

export type OverviewSample = {
  // Set by the desktop when resuming after a break in polling.
  baseline?: boolean;
  uptime: number;
  cpu: { count: number; total: number; idle: number; user: number; system: number; wait: number };
  load: NonNullable<RemoteSystemInfo["load"]>;
  memory: { total: number; available: number; free: number; cache: number; swapTotal: number; swapFree: number };
  networks: { name: string; rxBytes: number; txBytes: number }[];
  disks: {
    name: string; readBytes: number; writeBytes: number;
    operations: number; millis: number; stacked?: boolean;
  }[];
  details?: {
    hostname: string; os: string; kernel: string; arch: string;
    cpu: NonNullable<RemoteSystemInfo["cpu"]>; storage: RemoteDiskInfo[];
  };
};

export const WINDOW_SECONDS = 60;
export type ChartKind = "networks" | "disks";
export type RatePoint = {
  age: number;
  first: number;
  second: number;
  iops?: number;
  latency?: number;
};

export function appendSample(history: OverviewSample[], next: OverviewSample) {
  const last = history[history.length - 1];
  if (!last || next.uptime <= last.uptime || next.uptime - last.uptime > WINDOW_SECONDS) return [next];
  // Keep one baseline just outside the chart for the first visible delta.
  const start = history.findIndex((sample) => next.uptime - sample.uptime <= WINDOW_SECONDS);
  return [...history.slice(Math.max(start - 1, 0)), next];
}

export function cpuUsage(prev: OverviewSample["cpu"] | undefined, cpu: OverviewSample["cpu"]) {
  if (!prev || cpu.count !== prev.count || cpu.total <= prev.total || cpu.idle < prev.idle) return;
  const percent = (delta: number) => Math.min(100, Math.max(0, delta * 100 / (cpu.total - prev.total)));
  const wait = Math.max(0, cpu.wait - prev.wait);
  return {
    used: 100 - percent(cpu.idle - prev.idle + wait),
    user: percent(cpu.user - prev.user),
    system: percent(cpu.system - prev.system),
    wait: percent(wait),
  };
}

function counters(sample: OverviewSample, kind: ChartKind, name: string) {
  if (kind === "networks") {
    return sample.networks
      .filter((net) => !name || net.name === name)
      .map((net) => ({ name: net.name, first: net.txBytes, second: net.rxBytes, operations: 0, millis: 0 }));
  }
  return sample.disks
    .filter((disk) => name ? disk.name === name : !disk.stacked)
    .map((disk) => ({ name: disk.name, first: disk.readBytes, second: disk.writeBytes, operations: disk.operations, millis: disk.millis }));
}

// Compare each interface or drive with itself. Hotplug and reset counters
// must not contribute their lifetime totals to this interval.
export function rateSeries(history: OverviewSample[], kind: ChartKind, name: string) {
  const points: (RatePoint | null)[] = [];
  if (!history.length) return points;
  const end = history[history.length - 1].uptime;
  let prev = new Map(counters(history[0], kind, name).map((d) => [d.name, d]));
  for (let i = 1; i < history.length; i++) {
    const sample = history[i];
    const seconds = sample.uptime - history[i - 1].uptime;
    const current = counters(sample, kind, name);
    let first = 0, second = 0, operations = 0, millis = 0;
    let valid = false;
    for (const device of current) {
      const old = prev.get(device.name);
      if (!old || device.first < old.first || device.second < old.second ||
          device.operations < old.operations || device.millis < old.millis) continue;
      first += device.first - old.first;
      second += device.second - old.second;
      operations += device.operations - old.operations;
      millis += device.millis - old.millis;
      valid = true;
    }
    prev = new Map(current.map((d) => [d.name, d]));
    points.push(valid && !sample.baseline && seconds > 0 ? {
      age: end - sample.uptime,
      first: first / seconds,
      second: second / seconds,
      iops: operations / seconds,
      latency: operations ? millis / operations : undefined,
    } : null);
  }
  return points;
}

export function formatBytes(value: number, decimals = 1) {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value.toFixed(i ? decimals : 0)} ${units[i]}`;
}

export function formatUptime(seconds: number) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor(seconds / 3600) % 24;
  const minutes = Math.floor(seconds / 60) % 60;
  return tr("{0}{1}{2} 分钟", days ? days + " " + tr("天") + " " : "", hours || days ? hours + " " + tr("小时") + " " : "", minutes);
}

export function formatClock(time: number) {
  return new Date(time).toLocaleTimeString(getLocale(), { hour12: false });
}
