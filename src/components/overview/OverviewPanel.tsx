import { tr } from "../../i18n";
import { useState, type ReactNode } from "react";
import { Button, Select, Tooltip } from "antd";
import { Activity, ChevronDown, ChevronUp, RefreshCw, Server } from "lucide-react";
import type { ConnectionPayload, RemoteDiskInfo } from "../../types";
import { PanelDataError, PanelLoading } from "../PanelData";
import { cpuUsage, formatBytes, formatClock, formatUptime, type OverviewSample } from "./metrics";
import { TrafficChart } from "./TrafficChart";
import { useOverview } from "./useOverview";

const intervals = () => [1, 3, 5, 10].map((seconds) => ({ value: seconds * 1000, label: tr("每 {0} 秒", seconds) }));

export function OverviewPanel({ connection }: { connection: ConnectionPayload }) {
  const [interval, setIntervalMs] = useState(3000);
  const { history, details, updatedAt, error, refreshing, refresh } = useOverview(connection, interval);
  const current = history[history.length - 1];

  return (
    <section className="workspace-panel overview" aria-label={tr("服务器概览")}>
      {error && <PanelDataError error={error} loaded={!!current} onRetry={refresh} />}
      {!current && !error && <PanelLoading layout="cards" label={tr("正在读取服务器状态")} />}
      {current && (
        <>
          <section className="overview-block">
            <header className="overview-heading">
              <h3><Activity size={17} />{tr("服务器状态")}</h3>
              <div className="overview-actions">
                <span className="overview-updated" data-failed={!!error}>
                  {error ? tr("上次成功") : tr("更新于")} {formatClock(updatedAt)}
                </span>
                <Select aria-label={tr("自动刷新间隔")} size="small" popupMatchSelectWidth={false}
                  value={interval} onChange={setIntervalMs} options={intervals()} />
                <Tooltip title={tr("立即刷新")}>
                  <Button aria-label={tr("立即刷新")} size="small" icon={<RefreshCw size={14} />}
                    onClick={refresh} loading={refreshing} />
                </Tooltip>
              </div>
            </header>
            <ServerStatus current={current} prev={history[history.length - 2]} details={details} />
          </section>
          <div className="overview-charts">
            <TrafficChart kind="networks" history={history} updatedAt={updatedAt} />
            <TrafficChart kind="disks" history={history} updatedAt={updatedAt} />
          </div>
          {details && (
            <section className="overview-block overview-system">
              <header className="overview-heading"><h3><Server size={16} />{tr("系统信息")}</h3></header>
              <dl>
                <div><dt>{tr("主机名")}</dt><dd>{details.hostname || "—"}</dd></div>
                <div><dt>{tr("操作系统")}</dt><dd>{details.os || "Linux"}</dd></div>
                <div><dt>{tr("运行时间")}</dt><dd>{formatUptime(current.uptime)}</dd></div>
                <div><dt>{tr("内核版本")}</dt><dd>{details.kernel || "—"}</dd></div>
                <div><dt>{tr("CPU 型号")}</dt><dd>{details.cpu.model || "—"}</dd></div>
                <div><dt>{tr("架构")}</dt><dd>{details.arch === "amd64" ? "x86_64" : details.arch}</dd></div>
              </dl>
            </section>
          )}
        </>
      )}
    </section>
  );
}

function Gauge({ label, percent, caption, children, tone }: {
  label: string;
  percent?: number;
  caption: string;
  children: ReactNode;
  tone: string;
}) {
  const value = percent === undefined ? "—" : percent.toFixed(1);
  return (
    <Tooltip title={<div className="overview-tooltip">{children}</div>} trigger={["hover", "focus"]}>
      <div className="overview-gauge" data-tone={tone} tabIndex={0} aria-label={`${label} ${value}%，${caption}`}>
        <div className="overview-dial">
          <svg viewBox="0 0 100 100" aria-hidden="true">
            <circle cx="50" cy="50" r="45" />
            {percent !== undefined && percent > 0 && (
              <circle cx="50" cy="50" r="45" pathLength="100"
                strokeDasharray={`${Math.min(percent, 100)} 100`} transform="rotate(-90 50 50)" />
            )}
          </svg>
          <strong>{value}{percent !== undefined && <small>%</small>}</strong>
          <span>{label}</span>
        </div>
        <div className="overview-caption">{caption}</div>
      </div>
    </Tooltip>
  );
}

function DiskGauge({ disk }: { disk: RemoteDiskInfo }) {
  return (
    <Gauge label={tr("磁盘 {0}", disk.mountPoint)} tone="disk" percent={100 * disk.usedBytes / disk.totalBytes}
      caption={`${formatBytes(disk.usedBytes)} / ${formatBytes(disk.totalBytes)}`}>
      <strong>{disk.mountPoint}</strong>
      {disk.device && <span>{disk.device} · {disk.fileSystem}</span>}
      <span>{tr("可用空间")}　{formatBytes(disk.availableBytes)}</span>
      {!!disk.inodes && <span>{tr("Inode 已用")}　{(100 * (1 - (disk.freeInodes ?? 0) / disk.inodes)).toFixed(1)}%</span>}
    </Gauge>
  );
}

function ServerStatus({ current, prev, details }: {
  current: OverviewSample;
  prev?: OverviewSample;
  details: OverviewSample["details"];
}) {
  const [expanded, setExpanded] = useState(false);
  const { load, cpu, memory } = current;
  const usage = cpuUsage(current.baseline ? undefined : prev?.cpu, cpu);
  const averages = [load.oneMinute, load.fiveMinutes, load.fifteenMinutes].map((n) => n.toFixed(2));
  const used = Math.max(0, memory.total - memory.available);
  const disks = details?.storage ?? [];
  return (
    <>
      <div className="overview-gauges">
        <Gauge label={tr("负载")} tone="load" percent={load.oneMinute / (cpu.count * 1.5) * 100}
          caption={averages.join(" / ")}>
          <strong>{tr("平均负载")}</strong>
          <span>{tr("1 / 5 / 15 分钟")}　{averages.join(" / ")}</span>
          <span>{tr("按 1 分钟负载 ÷（逻辑 CPU 数 × 1.5）估算")}</span>
        </Gauge>
        <Gauge label="CPU" tone="cpu" percent={usage?.used}
          caption={details?.cpu.cores ? tr("{0} 核 / {1} 线程", details.cpu.cores, cpu.count) : tr("{0} 线程", cpu.count)}>
          <strong>{details?.cpu.model || "CPU"}</strong>
          {usage ? <>
            <span>{tr("用户态")}　{usage.user.toFixed(1)}%</span>
            <span>{tr("内核态")}　{usage.system.toFixed(1)}%</span>
            <span>{tr("I/O 等待")}　{usage.wait.toFixed(1)}%</span>
          </> : <span>{tr("等待下一次采样")}</span>}
        </Gauge>
        <Gauge label={tr("内存")} tone="memory" percent={memory.total ? used / memory.total * 100 : undefined}
          caption={memory.total ? `${formatBytes(used)} / ${formatBytes(memory.total)}` : tr("暂无数据")}>
          <strong>{tr("内存")}</strong>
          <span>{tr("可用")}　{formatBytes(memory.available)}</span>
          <span>{tr("空闲")}　{formatBytes(memory.free)}</span>
          <span>{tr("缓存与缓冲区")}　{formatBytes(memory.cache)}</span>
          <span>{tr("交换空间")}　{memory.swapTotal
            ? `${formatBytes(memory.swapTotal - memory.swapFree)} / ${formatBytes(memory.swapTotal)}`
            : tr("未启用")}</span>
        </Gauge>
        {(expanded ? disks : disks.slice(0, 2)).map((disk) => <DiskGauge key={disk.mountPoint} disk={disk} />)}
      </div>
      {disks.length > 2 && (
        <div className="overview-more">
          <Button size="small" type="text" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
            icon={expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}>
            {expanded ? tr("收起磁盘") : tr("另有 {0} 个挂载点", disks.length - 2)}
          </Button>
        </div>
      )}
    </>
  );
}
