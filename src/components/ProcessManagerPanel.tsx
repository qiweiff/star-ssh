import { getLocale, localizeMessage, tr } from "../i18n";
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { usePanelData } from "../hooks/usePanelData";
import { PanelData } from "./PanelData";
import {
  App as AntApp,
  Button,
  Input,
  InputNumber,
  Pagination,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import { RefreshCw, Skull } from "lucide-react";
import type { ConnectionPayload, RemoteProcessInfo, RemoteProcessList } from "../types";
import type { ColumnsType, SortOrder } from "antd/es/table/interface";
import { useScopedModal } from "../utils/tabScopedModal";

type ProcessManagerPanelProps = {
  connection: ConnectionPayload;
};

const SIGNAL_OPTIONS = [
  { label: "TERM", value: "TERM" },
  { label: "KILL", value: "KILL" },
  { label: "HUP", value: "HUP" },
  { label: "INT", value: "INT" },
];

const PROCESS_POLL_INTERVAL_MS = 2_500;

type ProcessSortField = "pid" | "ppid" | "cpuPercent" | "memoryRss";
type ProcessSortState = {
  field: ProcessSortField;
  order: SortOrder;
};

export function ProcessManagerPanel({ connection }: ProcessManagerPanelProps) {
  const { message } = AntApp.useApp();
  const modal = useScopedModal();
  const sortStateRef = useRef<ProcessSortState>({ field: "cpuPercent", order: "descend" });
  const [keyword, setKeyword] = useState("");
  const [portFilter, setPortFilter] = useState<number | null>(null);
  const [signal, setSignal] = useState("TERM");
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [sortField, setSortField] = useState<ProcessSortField>("cpuPercent");
  const [sortOrder, setSortOrder] = useState<SortOrder>("descend");
  const [processOrder, setProcessOrder] = useState<number[]>([]);
  const readProcesses = useCallback(() =>
    invoke<RemoteProcessList>("get_star_ssh_process_list", { request: { connection } }),
  [connection]);
  const state = usePanelData(connection, readProcesses, {
    pollMs: autoRefresh ? PROCESS_POLL_INTERVAL_MS : undefined,
  });
  const { refresh: loadProcesses } = state;
  const deferredProcessList = useDeferredValue(state.data);

  useEffect(() => {
    sortStateRef.current = { field: sortField, order: sortOrder };
  }, [sortField, sortOrder]);

  useEffect(() => {
    if (!deferredProcessList) return;
    const { field, order } = sortStateRef.current;
    setProcessOrder((previous) => mergeProcessOrder(previous, deferredProcessList.processes, field, order));
  }, [deferredProcessList]);

  const filteredProcesses = useMemo(() => {
    const value = keyword.trim().toLowerCase();
    const processes = deferredProcessList?.processes ?? [];
    return processes.filter((process) => {
      const matchesPort =
        portFilter === null ||
        process.listeningPorts?.some((port) => port.port === portFilter);
      if (!matchesPort) {
        return false;
      }
      return !value || processMatchesKeyword(process, value);
    });
  }, [deferredProcessList, keyword, portFilter]);

  const sortedProcesses = useMemo(
    () => orderProcesses(filteredProcesses, processOrder, sortField, sortOrder),
    [filteredProcesses, processOrder, sortField, sortOrder],
  );

  const pagedProcesses = useMemo(() => {
    const start = (page - 1) * pageSize;
    return sortedProcesses.slice(start, start + pageSize);
  }, [page, pageSize, sortedProcesses]);

  useEffect(() => {
    setPage(1);
  }, [keyword, portFilter]);

  useEffect(() => {
    const maxPage = Math.max(1, Math.ceil(sortedProcesses.length / pageSize));
    if (page > maxPage) {
      setPage(maxPage);
    }
  }, [page, pageSize, sortedProcesses.length]);

  const killProcess = useCallback(async (process: RemoteProcessInfo) => {

    modal.confirm({
      title: tr("向进程 {0} 发送 {1}？", process.pid, signal),
      content: process.command || process.name,
      okText: signal === "KILL" ? tr("强制结束") : tr("发送信号"),
      okButtonProps: { danger: true },
      cancelText: tr("取消"),
      onOk: async () => {
        try {
          await invoke("kill_star_ssh_process", {
            request: { connection, pid: process.pid, signal },
          });
          message.success(tr("已发送信号"));
          await loadProcesses();
        } catch (error) {
          message.error(localizeMessage(String(error)));
        }
      },
    });
  }, [connection, loadProcesses, message, modal, signal]);

  const locale = getLocale();
  const columns = useMemo<ColumnsType<RemoteProcessInfo>>(
    () => [
      {
        title: "PID",
        dataIndex: "pid",
        width: 82,
        sorter: true,
        sortOrder: sortField === "pid" ? sortOrder : null,
        shouldCellUpdate: (record, previous) => record.pid !== previous.pid,
      },
      {
        title: "PPID",
        dataIndex: "ppid",
        width: 150,
        sorter: true,
        sortOrder: sortField === "ppid" ? sortOrder : null,
        render: (value: number, process) =>
          process.parentName ? `${value} ${process.parentName}` : value,
        shouldCellUpdate: (record, previous) =>
          record.ppid !== previous.ppid || record.parentName !== previous.parentName,
      },
      {
        title: tr("线程"),
        dataIndex: "threads",
        width: 72,
        render: (value?: number) => value || "-",
        shouldCellUpdate: (record, previous) => record.threads !== previous.threads,
      },
      {
        title: tr("用户"),
        dataIndex: "user",
        width: 120,
        ellipsis: true,
        shouldCellUpdate: (record, previous) => record.user !== previous.user,
      },
      {
        title: tr("状态"),
        dataIndex: "state",
        width: 148,
        render: (state?: string) => <Tag className="process-manager-state">{formatProcessState(state)}</Tag>,
      },
      {
        title: tr("监听端口"),
        dataIndex: "listeningPorts",
        width: 180,
        ellipsis: true,
        render: (_: unknown, process) =>
          process.listeningPorts?.length
            ? process.listeningPorts.map((port) => (
                <Tag key={`${port.protocol}-${port.address}-${port.port}`}>
                  {port.protocol.toUpperCase()} {port.port}
                </Tag>
              ))
            : "-",
        shouldCellUpdate: (record, previous) =>
          record.listeningPorts !== previous.listeningPorts,
      },
      {
        title: "CPU",
        dataIndex: "cpuPercent",
        width: 82,
        sorter: true,
        sortOrder: sortField === "cpuPercent" ? sortOrder : null,
        render: (value?: number) => `${(value ?? 0).toFixed(1)}%`,
        shouldCellUpdate: (record, previous) => record.cpuPercent !== previous.cpuPercent,
      },
      {
        title: tr("内存"),
        dataIndex: "memoryRss",
        width: 96,
        sorter: true,
        sortOrder: sortField === "memoryRss" ? sortOrder : null,
        render: (value?: number) => formatBytes(value),
        shouldCellUpdate: (record, previous) => record.memoryRss !== previous.memoryRss,
      },
      {
        title: tr("运行时长"),
        dataIndex: "startedAt",
        width: 114,
        render: (value?: string) => formatDurationSince(value),
      },
      {
        title: tr("命令"),
        dataIndex: "command",
        width: 180,
        ellipsis: true,
        render: (_: string, process) => process.command || process.name,
        shouldCellUpdate: (record, previous) =>
          record.command !== previous.command || record.name !== previous.name,
      },
      {
        title: "",
        width: 60,
        render: (_, process) => (
          <Tooltip title={tr("发送信号")}>
            <Button
              danger
              size="small"
              type="text"
              aria-label={tr("发送信号")}
              icon={<Skull size={14} />}
              onClick={() => void killProcess(process)}
            />
          </Tooltip>
        ),
      },
    ],
    [killProcess, sortField, sortOrder, locale],
  );

  return (
    <section className="workspace-panel workspace-panel-framed process-manager-panel">
      <div className="process-manager-toolbar">
        <div className="process-manager-title">
          <Typography.Text strong>{tr("进程管理器")}</Typography.Text>
          <Typography.Text type="secondary">
            {formatProcessCount(keyword, portFilter, filteredProcesses.length, deferredProcessList?.processes.length)}
          </Typography.Text>
        </div>
        <Pagination
          className="process-manager-pagination"
          size="small"
          current={page}
          pageSize={pageSize}
          total={sortedProcesses.length}
          showSizeChanger
          pageSizeOptions={[20, 50, 100, 200]}
          onChange={(nextPage, nextPageSize) => {
            setPage(nextPage);
            setPageSize(nextPageSize);
          }}
        />
        <Space.Compact size="small" className="process-manager-filters">
          <InputNumber
            className="process-manager-port-search"
            min={1}
            max={65535}
            controls={false}
            placeholder={tr("端口")}
            value={portFilter}
            onChange={(value) => setPortFilter(typeof value === "number" ? value : null)}
          />
          <Input.Search
            allowClear
            placeholder={tr("搜索 PID / 用户 / 命令 / 端口")}
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
          />
          <Select aria-label={tr("信号")} value={signal} options={SIGNAL_OPTIONS} onChange={setSignal} />
          <Switch
            aria-label={tr("自动刷新")}
            checked={autoRefresh}
            checkedChildren={tr("轮询")}
            unCheckedChildren={tr("暂停")}
            onChange={setAutoRefresh}
          />
          <Tooltip title={tr("刷新")}>
            <Button aria-label={tr("刷新")} icon={<RefreshCw size={14} />} loading={state.loading} onClick={() => void loadProcesses()} />
          </Tooltip>
        </Space.Compact>
      </div>
      <PanelData state={state} label={tr("正在读取进程列表")} skeletonColumns={columns} empty={pagedProcesses.length ? undefined : tr("没有匹配的进程")}>
        <Table<RemoteProcessInfo>
          className="process-manager-table"
          size="small"
          rowKey="pid"
          pagination={false}
          dataSource={pagedProcesses}
          expandable={{
            expandedRowRender: (process) => <ProcessDetails process={process} />,
            rowExpandable: () => true,
          }}
          onChange={(_, __, sorter) => {
            const activeSorter = Array.isArray(sorter) ? sorter[0] : sorter;
            const field = activeSorter.field;
            if (isProcessSortField(field) && activeSorter.order) {
              setSortField(field);
              setSortOrder(activeSorter.order);
              setProcessOrder(sortProcessesByField(deferredProcessList?.processes ?? [], field, activeSorter.order));
            }
          }}
          columns={columns}
        />
      </PanelData>
    </section>
  );
}

function ProcessDetails({ process }: { process: RemoteProcessInfo }) {
  const rows = processDetailRows(process);

  return (
    <div className="process-manager-details">
      {rows.map(([label, value]) => (
        <div className="process-manager-detail-item" key={label}>
          <Typography.Text type="secondary">{label}</Typography.Text>
          <Typography.Text>{value}</Typography.Text>
        </div>
      ))}
    </div>
  );
}

function processMatchesKeyword(process: RemoteProcessInfo, keyword: string) {
  return [
    String(process.pid),
    String(process.ppid),
    process.user,
    process.state,
    process.name,
    process.parentName,
    process.command,
    process.executable,
    process.cwd,
    ...(process.listeningPorts?.map(formatProcessPort) ?? []),
  ]
    .filter(Boolean)
    .some((field) => field!.toLowerCase().includes(keyword));
}

function processDetailRows(process: RemoteProcessInfo) {
  return [
    [tr("命令"), process.command || process.name],
    [tr("可执行文件"), process.executable || "-"],
    [tr("工作目录"), process.cwd || "-"],
    [tr("启动时间"), formatDateTime(process.startedAt)],
    [tr("运行时长"), formatDurationSince(process.startedAt)],
    [tr("线程数"), process.threads ? String(process.threads) : "-"],
    [tr("优先级 / Nice"), `${process.priority ?? "-"} / ${process.nice ?? "-"}`],
    [tr("虚拟内存"), formatBytes(process.memoryVsz)],
    [tr("打开文件数"), process.fdCount ? String(process.fdCount) : "-"],
    [tr("监听端口"), process.listeningPorts?.length ? process.listeningPorts.map(formatProcessPort).join("  ") : "-"],
    [tr("读取 / 写入"), `${formatBytes(process.readBytes)} / ${formatBytes(process.writeBytes)}`],
    ["cgroup", process.cgroup || "-"],
  ];
}

function formatBytes(value?: number) {
  if (!value) {
    return "-";
  }
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }
  return `${size.toFixed(size >= 10 || unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
}

function formatDateTime(value?: string) {
  if (!value) {
    return "-";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return date.toLocaleString(getLocale());
}

function formatDurationSince(value?: string) {
  if (!value) {
    return "-";
  }
  const startedAt = new Date(value).getTime();
  if (Number.isNaN(startedAt)) {
    return "-";
  }
  const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) {
    return tr("{0}天 {1}时", days, hours);
  }
  if (hours > 0) {
    return tr("{0}时 {1}分", hours, minutes);
  }
  if (minutes > 0) {
    return tr("{0}分", minutes);
  }
  return tr("{0}秒", seconds);
}

function formatProcessState(state?: string) {
  if (!state) {
    return "-";
  }
  const labels: Record<string, string> = {
    R: tr("运行"),
    S: tr("睡眠"),
    D: tr("不可中断"),
    Z: tr("僵尸"),
    T: tr("停止"),
    t: tr("跟踪停止"),
    I: tr("空闲"),
    X: tr("死亡"),
    x: tr("死亡"),
    K: tr("唤醒中"),
    P: tr("暂停"),
    W: tr("分页"),
    L: tr("锁定内存"),
  };
  return `${state} ${labels[state] ?? tr("未知")}`;
}

function isProcessSortField(value: unknown): value is ProcessSortField {
  return value === "pid" || value === "ppid" || value === "cpuPercent" || value === "memoryRss";
}

function formatProcessCount(keyword: string, portFilter: number | null, visibleCount: number, totalCount?: number) {
  if (totalCount === undefined) {
    return tr("等待加载");
  }
  if (!keyword.trim() && portFilter === null) {
    return tr("{0} 个进程", totalCount);
  }
  return tr("{0} 个匹配 / 共 {1} 个", visibleCount, totalCount);
}

function formatProcessPort(port: NonNullable<RemoteProcessInfo["listeningPorts"]>[number]) {
  return `${port.protocol.toUpperCase()} ${port.address}:${port.port}`;
}

function mergeProcessOrder(
  currentOrder: number[],
  processes: RemoteProcessInfo[],
  sortField: ProcessSortField,
  sortOrder: SortOrder,
) {
  if (currentOrder.length === 0) {
    return sortProcessesByField(processes, sortField, sortOrder);
  }

  const processIds = new Set(processes.map((process) => process.pid));
  const orderedIds = currentOrder.filter((pid) => processIds.has(pid));
  const orderedIdSet = new Set(orderedIds);
  const newProcesses = processes.filter((process) => !orderedIdSet.has(process.pid));
  return [...orderedIds, ...sortProcessesByField(newProcesses, sortField, sortOrder)];
}

function orderProcesses(
  processes: RemoteProcessInfo[],
  processOrder: number[],
  sortField: ProcessSortField,
  sortOrder: SortOrder,
) {
  if (processOrder.length === 0) {
    return sortProcessesByFieldValues(processes, sortField, sortOrder);
  }

  const byPid = new Map(processes.map((process) => [process.pid, process]));
  const ordered = processOrder
    .map((pid) => byPid.get(pid))
    .filter((process): process is RemoteProcessInfo => Boolean(process));
  const orderedIds = new Set(ordered.map((process) => process.pid));
  const unordered = processes.filter((process) => !orderedIds.has(process.pid));
  return [...ordered, ...sortProcessesByFieldValues(unordered, sortField, sortOrder)];
}

function sortProcessesByField(
  processes: RemoteProcessInfo[],
  sortField: ProcessSortField,
  sortOrder: SortOrder,
) {
  return sortProcessesByFieldValues(processes, sortField, sortOrder).map((process) => process.pid);
}

function sortProcessesByFieldValues(
  processes: RemoteProcessInfo[],
  sortField: ProcessSortField,
  sortOrder: SortOrder,
) {
  const direction = sortOrder === "ascend" ? 1 : -1;
  return [...processes].sort((first, second) => {
    const firstValue = first[sortField] ?? 0;
    const secondValue = second[sortField] ?? 0;
    if (firstValue === secondValue) {
      return first.pid - second.pid;
    }
    return (firstValue - secondValue) * direction;
  });
}
