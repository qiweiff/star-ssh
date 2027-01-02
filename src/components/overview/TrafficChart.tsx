import { listSeparator, tr } from "../../i18n";
import { useId, useMemo, useState } from "react";
import { Select, Tooltip } from "antd";
import { ArrowDown, ArrowUp, HardDrive, Network } from "lucide-react";
import { useWorkspaceVisible } from "../../utils/workspaceActivity";
import { formatBytes, formatClock, rateSeries, WINDOW_SECONDS, type ChartKind, type OverviewSample, type RatePoint } from "./metrics";

function rate(bytes?: number) {
  return bytes === undefined ? "—" : formatBytes(bytes, 2) + "/s";
}

export function TrafficChart({ kind, history, updatedAt }: {
  kind: ChartKind;
  history: OverviewSample[];
  updatedAt: number;
}) {
  const [selection, setSelection] = useState("");
  const current = history[history.length - 1];
  const network = kind === "networks";
  const devices = current[kind];
  const device = devices.some((d) => d.name === selection) ? selection : "";
  const points = useMemo(() => rateSeries(history, kind, device), [history, kind, device]);
  const last = points[points.length - 1];
  const labels = network ? [tr("上传"), tr("下载")] : [tr("读取"), tr("写入")];
  const nets = current.networks.filter((net) => !device || net.name === device);
  const totals = network ? [
    tr("累计上传 {0}", formatBytes(nets.reduce((sum, n) => sum + n.txBytes, 0))),
    tr("累计下载 {0}", formatBytes(nets.reduce((sum, n) => sum + n.rxBytes, 0))),
  ] : [
    `IOPS ${last?.iops === undefined ? "—" : Math.round(last.iops)}`,
    tr("平均延迟 {0}", last?.latency === undefined ? "—" : last.latency.toFixed(2) + " ms"),
  ];
  return (
    <section className="overview-block overview-traffic" data-kind={kind}>
      <header className="overview-heading">
        <h3>{network ? <Network size={17} /> : <HardDrive size={17} />}{network ? tr("网络流量") : tr("磁盘 I/O")}</h3>
        <Select
          size="small"
          aria-label={network ? tr("选择网卡") : tr("选择磁盘")}
          value={device}
          onChange={setSelection}
          disabled={!devices.length}
          popupMatchSelectWidth={false}
          options={[
            { value: "", label: network ? tr("全部网卡") : tr("全部磁盘") },
            ...devices.map(({ name }) => ({ value: name, label: name })),
          ]}
        />
      </header>
      <div className="overview-speeds">
        {labels.map((label, index) => (
          <div key={label}>
            <span className="overview-series-label">
              {network ? index ? <ArrowDown size={15} /> : <ArrowUp size={15} /> : <i />}
              {label}
            </span>
            <strong>{rate(index ? last?.second : last?.first)}</strong>
            <span className="overview-total">{devices.length ? totals[index] : "—"}</span>
          </div>
        ))}
      </div>
      <Plot key={device} points={points} labels={labels} updatedAt={updatedAt}
        empty={devices.length ? tr("等待下一次采样") : network ? tr("未检测到网卡") : tr("未检测到磁盘 I/O 数据")} />
    </section>
  );
}

// Round the grid step up in the same unit as the largest value.
function gridScale(peak: number) {
  const units = ["B/s", "KB/s", "MB/s", "GB/s", "TB/s"];
  let index = 0;
  while (peak >= 1024 && index < units.length - 1) {
    peak /= 1024;
    index++;
  }
  const magnitude = 10 ** Math.floor(Math.log10(peak / 4 || 1));
  const step = Math.ceil(peak / 4 / magnitude || 1) * magnitude;
  return { unit: units[index], step, max: 4 * step * 1024 ** index };
}

const ticks = [0, 1, 2, 3, 4];
const x = (point: RatePoint) => 100 * (1 - point.age / WINDOW_SECONDS);

function Plot({ points, updatedAt, labels, empty }: {
  points: (RatePoint | null)[];
  updatedAt: number;
  labels: string[];
  empty: string;
}) {
  const id = useId();
  const visible = useWorkspaceVisible();
  const [cursor, setCursor] = useState<number>();
  const samples = points.filter((point): point is RatePoint => !!point);
  const { unit, step, max } = gridScale(Math.max(0, ...samples.map((point) => Math.max(point.first, point.second))));
  const y = (value: number) => 100 - 100 * value / max;
  const time = (age: number) => formatClock(updatedAt - age * 1000);
  const focus = cursor === undefined ? undefined : samples.reduce<RatePoint | undefined>((closest, p) =>
    !closest || Math.abs(x(p) - cursor) < Math.abs(x(closest) - cursor) ? p : closest, undefined);
  const segments: RatePoint[][] = [];
  points.forEach((p, i) => {
    if (!p) return;
    if (!points[i - 1]) segments.push([]);
    segments[segments.length - 1].push(p);
  });

  return (
    <div className="overview-chart">
      <div className="overview-plot" tabIndex={0} role="group" aria-label={tr("最近 60 秒{0}速度，使用左右方向键查看采样", labels.join(listSeparator()))}
        onPointerMove={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          setCursor(100 * (event.clientX - rect.left) / rect.width);
        }}
        onPointerLeave={() => setCursor(undefined)}
        onKeyDown={(event) => {
          if (event.key === "Escape") setCursor(undefined);
          if (!samples.length || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
          event.preventDefault();
          const index = focus ? samples.indexOf(focus) + (event.key === "ArrowLeft" ? -1 : 1) : samples.length - 1;
          setCursor(x(samples[Math.max(0, Math.min(index, samples.length - 1))]));
        }}
        onBlur={() => setCursor(undefined)}
      >
        {ticks.map((tick) => (
          <div className="overview-grid-line" key={tick} style={{ bottom: `${tick * 25}%` }}>
            <span>{Number((tick * step).toFixed(2))}{tick === 4 ? " " + unit : ""}</span>
          </div>
        ))}
        {samples.length === 0 && <span className="overview-no-data">{empty}</span>}
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          {(["first", "second"] as const).map((key) => (
            <g key={key} className={`overview-line-${key}`}>
              <defs>
                <linearGradient id={id + key} x1="0" x2="0" y1="0" y2="1">
                  <stop offset="0%" stopColor="currentColor" stopOpacity="0.25" />
                  <stop offset="100%" stopColor="currentColor" stopOpacity="0.015" />
                </linearGradient>
              </defs>
              {segments.map((segment, i) => {
                const path = "M" + segment.map((p) => `${x(p)},${y(p[key])}`).join(" L");
                return (
                  <g key={i}>
                    <path d={`${path} L${x(segment[segment.length - 1])},100 L${x(segment[0])},100 Z`} fill={`url(#${id + key})`} />
                    <path d={path} stroke="currentColor" strokeWidth="2" fill="none" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
                  </g>
                );
              })}
            </g>
          ))}
        </svg>
        {(["first", "second"] as const).map((key) => {
          const point = focus ?? points[points.length - 1];
          return point && <i key={key} className={`overview-mark overview-line-${key}`}
            style={{ left: `${x(point)}%`, top: `${y(point[key])}%` }} />;
        })}
        {focus && visible && (
          <Tooltip open placement="top" title={
            <div className="overview-tooltip">
              <strong>{time(focus.age)}</strong>
              <span>{labels[0]}　{rate(focus.first)}</span>
              <span>{labels[1]}　{rate(focus.second)}</span>
            </div>
          }>
            <i className="overview-crosshair" style={{ left: `${x(focus)}%` }} />
          </Tooltip>
        )}
        <div className="overview-time">
          {ticks.map((tick) => <span key={tick}>{time((4 - tick) * WINDOW_SECONDS / 4)}</span>)}
        </div>
      </div>
    </div>
  );
}
