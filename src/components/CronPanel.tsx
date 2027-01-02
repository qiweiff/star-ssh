import { localizeMessage, tr } from "../i18n";
import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { usePanelData } from "../hooks/usePanelData";
import { PanelData } from "./PanelData";
import {
  App as AntApp,
  Button,
  Input,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import {
  CalendarClock,
  FileText,
  FolderOpen,
  PencilLine,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  UserRound,
} from "lucide-react";
import type {
  ConnectionPayload,
  CronEntry,
  CronOverview,
  CronStatus,
  CronSystemFile,
  CronUserCrontab,
} from "../types";
import { useScopedModal } from "../utils/tabScopedModal";

type CronPanelProps = {
  connection: ConnectionPayload;
  onOpenPath?: (path: string) => void;
};

type CronJobEditTarget =
  | { kind: "user"; user: string; content: string }
  | { kind: "file"; path: string; content: string };

const CRON_KEYWORD_PRESETS = ["@reboot", "@hourly", "@daily", "@weekly", "@monthly"];

export function CronPanel({ connection, onOpenPath }: CronPanelProps) {
  const { message } = AntApp.useApp();
  const modal = useScopedModal();
  const [keyword, setKeyword] = useState("");
  const readCron = useCallback(async () => {
    const status = await invoke<CronStatus>("cron_status", { request: { connection } });
    const overview = status.installed
      ? await invoke<CronOverview>("cron_list", { request: { connection } })
      : undefined;
    return { status, overview };
  }, [connection]);
  const state = usePanelData(connection, readCron);
  const { status, overview } = state.data ?? {};

  const totalJobs = useMemo(() => {
    if (!overview) return 0;
    const count = (entries: CronEntry[]) =>
      entries.filter((entry) => entry.kind === "job").length;
    return (
      overview.crontabs.reduce((sum, tab) => sum + count(tab.entries), 0) +
      overview.files.reduce((sum, file) => sum + count(file.entries), 0)
    );
  }, [overview]);

  const matchKeyword = useCallback(
    (entry: CronEntry) => {
      const value = keyword.trim().toLowerCase();
      if (!value) return true;
      return entry.raw.toLowerCase().includes(value);
    },
    [keyword],
  );

  async function saveTarget(target: CronJobEditTarget, content: string) {
    const request = { connection, content, expectedContent: target.content };
    try {
      if (target.kind === "user") {
        await invoke("cron_save_user", { request: { ...request, user: target.user } });
      } else {
        await invoke("cron_save_file", { request: { ...request, path: target.path } });
      }
    } catch (error) {
      await state.refresh();
      throw error;
    }
  }

  async function toggleEntry(target: CronJobEditTarget, entry: CronEntry) {
    const next = replaceLine(target.content, entry.line, toggleLineComment(entry.raw));
    try {
      await saveTarget(target, next);
      await state.refresh();
    } catch (error) {
      message.error(localizeMessage(String(error)));
    }
  }

  function deleteEntry(target: CronJobEditTarget, entry: CronEntry) {
    modal.confirm({
      title: tr("删除任务 {0}？", entry.schedule ?? ""),
      content: entry.command ?? entry.raw,
      okText: tr("删除"),
      okButtonProps: { danger: true },
      cancelText: tr("取消"),
      onOk: async () => {
        try {
          await saveTarget(target, removeLine(target.content, entry.line));
          await state.refresh();
          message.success(tr("已删除"));
        } catch (error) {
          message.error(localizeMessage(String(error)));
        }
      },
    });
  }

  function editEntry(target: CronJobEditTarget, systemFile: boolean, entry?: CronEntry) {
    let submit: (() => Promise<string | null>) | null = null;
    modal.confirm({
      title: entry ? tr("编辑任务") : tr("新增任务"),
      icon: null,
      width: 520,
      content: (
        <CronJobForm
          systemFile={systemFile}
          initialSchedule={entry?.schedule ?? ""}
          initialUser={entry?.user ?? "root"}
          initialCommand={entry?.command ?? ""}
          registerSubmit={(fn) => {
            submit = fn;
          }}
        />
      ),
      okText: tr("保存"),
      cancelText: tr("取消"),
      onOk: async () => {
        const jobLine = submit ? await submit() : null;
        if (!jobLine) {
          const warning = tr("请填写调度和命令");
          message.warning(warning);
          throw new Error(warning);
        }
        const next = entry
          ? replaceLine(target.content, entry.line, jobLine)
          : appendLine(target.content, jobLine);
        try {
          await saveTarget(target, next);
          await state.refresh();
          message.success(tr("已保存"));
        } catch (error) {
          message.error(localizeMessage(String(error)));
          throw error;
        }
      },
    });
  }

  return (
    <section className="workspace-panel workspace-panel-framed cron-panel">
      <div className="cron-toolbar">
        <Typography.Text strong>Cron</Typography.Text>
        <Input
          size="small"
          prefix={<Search size={14} />}
          placeholder={tr("搜索任务")}
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
        />
        <Space size={8} wrap>
          {status?.daemon ? <Tag color="success">{tr("运行中")}</Tag> : null}
          {status && !status.isRoot ? (
            <Tooltip title={tr("当前不是 root，仅能管理自己的 crontab")}>
              <Tag color="warning">{tr("仅当前用户")}</Tag>
            </Tooltip>
          ) : null}
          {overview && <Typography.Text type="secondary">{tr("{0} 个任务", totalJobs)}</Typography.Text>}
          <Tooltip title={tr("刷新")}>
            <Button
              size="small"
              aria-label={tr("刷新")}
              icon={<RefreshCw size={14} />}
              loading={state.loading}
              onClick={() => void state.refresh()}
            />
          </Tooltip>
        </Space>
      </div>

      <PanelData state={state} label={tr("正在读取定时任务")} layout="table" empty={status?.installed === false ? tr("远端未安装 crontab") : undefined}>
        <div className="cron-section-list">
          {overview?.crontabs.map((tab) => (
            <UserCrontabCard
              key={tab.user}
              tab={tab}
              isCurrent={tab.user === status?.currentUser}
              matchKeyword={matchKeyword}
              onAdd={() =>
                editEntry({ kind: "user", user: tab.user, content: tab.content }, false)
              }
              onToggle={(entry) =>
                void toggleEntry({ kind: "user", user: tab.user, content: tab.content }, entry)
              }
              onEdit={(entry) =>
                editEntry({ kind: "user", user: tab.user, content: tab.content }, false, entry)
              }
              onDelete={(entry) =>
                deleteEntry({ kind: "user", user: tab.user, content: tab.content }, entry)
              }
            />
          ))}

          {overview?.files.map((file) => (
            <SystemFileCard
              key={file.path}
              file={file}
              matchKeyword={matchKeyword}
              onAdd={() =>
                editEntry({ kind: "file", path: file.path, content: file.content }, true)
              }
              onToggle={(entry) =>
                void toggleEntry({ kind: "file", path: file.path, content: file.content }, entry)
              }
              onEdit={(entry) =>
                editEntry({ kind: "file", path: file.path, content: file.content }, true, entry)
              }
              onDelete={(entry) =>
                deleteEntry({ kind: "file", path: file.path, content: file.content }, entry)
              }
            />
          ))}

          {overview && overview.periodic.length > 0 ? (
            <PeriodicSection periodic={overview.periodic} onOpenPath={onOpenPath} />
          ) : null}
        </div>
      </PanelData>
    </section>
  );
}

type UserCrontabCardProps = {
  tab: CronUserCrontab;
  isCurrent: boolean;
  matchKeyword: (entry: CronEntry) => boolean;
  onAdd: () => void;
  onToggle: (entry: CronEntry) => void;
  onEdit: (entry: CronEntry) => void;
  onDelete: (entry: CronEntry) => void;
};

function UserCrontabCard(props: UserCrontabCardProps) {
  const { tab, isCurrent, matchKeyword, onAdd, onToggle, onEdit, onDelete } = props;
  const jobs = tab.entries.filter((entry) => entry.kind === "job" && matchKeyword(entry));
  return (
    <article className="cron-card">
      <div className="cron-card-header">
        <Space size={8}>
          <UserRound size={14} />
          <Typography.Text strong>{tab.user}</Typography.Text>
          {isCurrent ? <Tag color="processing">{tr("当前用户")}</Tag> : null}
          <Typography.Text type="secondary">{tr("{0} 个任务", jobs.length)}</Typography.Text>
        </Space>
        <Button size="small" icon={<Plus size={14} />} onClick={onAdd}>
          {tr("新增")}
        </Button>
      </div>
      <CronEntryTable entries={jobs} systemFile={false} onToggle={onToggle} onEdit={onEdit} onDelete={onDelete} />
    </article>
  );
}

type SystemFileCardProps = {
  file: CronSystemFile;
  matchKeyword: (entry: CronEntry) => boolean;
  onAdd: () => void;
  onToggle: (entry: CronEntry) => void;
  onEdit: (entry: CronEntry) => void;
  onDelete: (entry: CronEntry) => void;
};

function SystemFileCard(props: SystemFileCardProps) {
  const { file, matchKeyword, onAdd, onToggle, onEdit, onDelete } = props;
  const jobs = file.entries.filter((entry) => entry.kind === "job" && matchKeyword(entry));
  return (
    <article className="cron-card">
      <div className="cron-card-header">
        <Space size={8}>
          <FileText size={14} />
          <Typography.Text strong code>{file.path}</Typography.Text>
          <Typography.Text type="secondary">{tr("{0} 个任务", jobs.length)}</Typography.Text>
        </Space>
        <Button size="small" icon={<Plus size={14} />} onClick={onAdd}>
          {tr("新增")}
        </Button>
      </div>
      <CronEntryTable entries={jobs} systemFile onToggle={onToggle} onEdit={onEdit} onDelete={onDelete} />
    </article>
  );
}

type CronEntryTableProps = {
  entries: CronEntry[];
  systemFile: boolean;
  onToggle: (entry: CronEntry) => void;
  onEdit: (entry: CronEntry) => void;
  onDelete: (entry: CronEntry) => void;
};

function CronEntryTable({ entries, systemFile, onToggle, onEdit, onDelete }: CronEntryTableProps) {
  if (entries.length === 0) {
    return <Typography.Text type="secondary">{tr("暂无任务")}</Typography.Text>;
  }
  const columns = [
    {
      title: tr("启用"),
      width: 82,
      render: (_: unknown, entry: CronEntry) => (
        <Switch size="small" checked={!entry.disabled} onChange={() => onToggle(entry)} />
      ),
    },
    {
      title: tr("调度"),
      dataIndex: "schedule",
      width: 140,
      ellipsis: true,
      render: (value: string) => <code className="cron-schedule">{value}</code>,
    },
    ...(systemFile
      ? [
          {
            title: tr("用户"),
            dataIndex: "user",
            width: 112,
            ellipsis: true,
          },
        ]
      : []),
    {
      title: tr("命令"),
      dataIndex: "command",
      ellipsis: true,
      render: (value: string) => <code className="cron-command">{value}</code>,
    },
    {
      title: tr("操作"),
      width: 92,
      render: (_: unknown, entry: CronEntry) => (
        <Space size={4}>
          <Button size="small" type="text" aria-label={tr("编辑任务")} icon={<PencilLine size={13} />} onClick={() => onEdit(entry)} />
          <Button size="small" type="text" danger aria-label={tr("删除")} icon={<Trash2 size={13} />} onClick={() => onDelete(entry)} />
        </Space>
      ),
    },
  ];
  return (
    <Table<CronEntry>
      size="small"
      rowKey="line"
      pagination={false}
      dataSource={entries}
      columns={columns}
    />
  );
}

function PeriodicSection({
  periodic,
  onOpenPath,
}: {
  periodic: { dir: string; name: string }[];
  onOpenPath?: (path: string) => void;
}) {
  const grouped = new Map<string, string[]>();
  for (const item of periodic) {
    const list = grouped.get(item.dir) ?? [];
    list.push(item.name);
    grouped.set(item.dir, list);
  }
  return (
    <article className="cron-card">
      <div className="cron-card-header">
        <Space size={8}>
          <CalendarClock size={14} />
          <Typography.Text strong>{tr("周期目录")}</Typography.Text>
        </Space>
      </div>
      <Space direction="vertical" size={8} className="cron-periodic">
        {Array.from(grouped.entries()).map(([dir, names]) => (
          <div key={dir}>
            <Typography.Text type="secondary" code>
              {dir}
            </Typography.Text>
            <div className="cron-periodic-list">
              {names.map((name) => {
                const path = `${dir}/${name}`;
                return (
                  <span key={path} className="cron-periodic-item">
                    <Typography.Text>{name}</Typography.Text>
                    {onOpenPath ? (
                      <Button
                        size="small"
                        type="text"
                        icon={<FolderOpen size={13} />}
                        onClick={() => onOpenPath(path)}
                      />
                    ) : null}
                  </span>
                );
              })}
            </div>
          </div>
        ))}
      </Space>
    </article>
  );
}

function toggleLineComment(raw: string): string {
  const trimmedStart = raw.trimStart();
  const indent = raw.slice(0, raw.length - trimmedStart.length);
  if (trimmedStart.startsWith("#")) {
    return `${indent}${trimmedStart.slice(1).trimStart()}`;
  }
  return `${indent}# ${trimmedStart}`;
}

function replaceLine(content: string, lineNo: number, nextLine: string): string {
  const lines = content.split("\n");
  if (lineNo - 1 < lines.length) {
    lines[lineNo - 1] = nextLine;
  }
  return lines.join("\n");
}

function removeLine(content: string, lineNo: number): string {
  const lines = content.split("\n");
  if (lineNo - 1 < lines.length) {
    lines.splice(lineNo - 1, 1);
  }
  return lines.join("\n");
}

function appendLine(content: string, line: string): string {
  const trimmed = content.replace(/\s*$/, "");
  return trimmed ? `${trimmed}\n${line}\n` : `${line}\n`;
}

type CronJobFormProps = {
  systemFile: boolean;
  initialSchedule: string;
  initialUser: string;
  initialCommand: string;
  registerSubmit: (fn: () => Promise<string | null>) => void;
};

function CronJobForm({
  systemFile,
  initialSchedule,
  initialUser,
  initialCommand,
  registerSubmit,
}: CronJobFormProps) {
  const [schedule, setSchedule] = useState(initialSchedule);
  const [user, setUser] = useState(initialUser);
  const [command, setCommand] = useState(initialCommand);

  useEffect(() => {
    registerSubmit(async () => {
      const trimmedSchedule = schedule.trim();
      const trimmedCommand = command.trim();
      if (!trimmedSchedule || !trimmedCommand) {
        return null;
      }
      return systemFile
        ? `${trimmedSchedule} ${(user || "root").trim()} ${trimmedCommand}`
        : `${trimmedSchedule} ${trimmedCommand}`;
    });
  }, [registerSubmit, schedule, user, command, systemFile]);

  return (
    <Space className="cron-modal-form" direction="vertical" size={10}>
      <div>
        <Typography.Text type="secondary">{tr("调度")}</Typography.Text>
        <Input
          value={schedule}
          placeholder="0 3 * * *"
          onChange={(event) => setSchedule(event.target.value)}
        />
        <Space size={4} wrap className="cron-presets">
          {CRON_KEYWORD_PRESETS.map((preset) => (
            <Tag key={preset} className="cron-preset-tag" onClick={() => setSchedule(preset)}>
              {preset}
            </Tag>
          ))}
        </Space>
      </div>
      {systemFile ? (
        <div>
          <Typography.Text type="secondary">{tr("执行用户")}</Typography.Text>
          <Input
            value={user}
            placeholder="root"
            onChange={(event) => setUser(event.target.value)}
          />
        </div>
      ) : null}
      <div>
        <Typography.Text type="secondary">{tr("命令")}</Typography.Text>
        <Input.TextArea
          value={command}
          rows={3}
          placeholder="/usr/bin/backup --full"
          onChange={(event) => setCommand(event.target.value)}
        />
      </div>
    </Space>
  );
}
