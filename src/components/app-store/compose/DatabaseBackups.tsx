import { getLocale, tr } from "../../../i18n";
import { useState } from "react";
import { useStoreMenuGuard } from "../storeMenu";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { Alert, App, Button, Input, InputNumber, Select, Space, Table, Tag, Tooltip, Typography } from "antd";
import { Archive, Clock3, Download, RotateCcw, Trash2 } from "lucide-react";
import type { ConnectionPayload } from "../../../types";
import { appErrorMessage } from "../../../utils/errors";
import { formatFileSize } from "../../../utils/fileDisplay";
import { ScopedModal } from "../../../utils/tabScopedModal";
import { validDatabaseName, type Backup } from "./database";
import type { DatabaseActions } from "./DatabaseConsole";
import { nameHint } from "./DatabaseAccess";
import css from "./Compose.module.css";

export function DatabaseBackups({ data, connection, dir, engine, locked, ready, run, confirm }: DatabaseActions & {
  connection: ConnectionPayload; dir: string;
}) {
  const redis = engine === "redis";
  const [selected, setSelected] = useState<string>();
  const [restore, setRestore] = useState<Backup>();
  const [name, setName] = useState("");
  const [downloading, setDownloading] = useState("");
  useStoreMenuGuard(!!downloading);
  const [schedule, setSchedule] = useState<{ hour: number; keep: number | null }>();
  const { message } = App.useApp();
  const names = data?.databases?.map(row => row.name) ?? [];
  const source = selected && names.includes(selected) ? selected : names[0];
  const disabled = locked || !!downloading;
  const backups = data?.backups ?? [];
  const valid = validDatabaseName(name) && !names.includes(name);
  const hourLabel = (hour: number) => `${String(hour).padStart(2, "0")}:00`;
  async function download(file: string) {
    setDownloading(file);
    try {
      const localPath = await save({ defaultPath: file, title: tr("保存数据库备份") });
      if (!localPath) return;
      await invoke("file_download", {
        request: { connection, taskId: crypto.randomUUID(), localPath, remotePath: `${dir}/backups/${file}` },
      });
      message.success(tr("备份已下载"));
    } catch (error) { message.error(appErrorMessage(error)); }
    finally { setDownloading(""); }
  }
  return <>
    <section className={css.recipe}>
      <div className={css.runHeader}>
        <Space wrap><Clock3 size={17} /><Typography.Text strong>{tr("定时备份")}</Typography.Text>
          {data?.schedule ? <Tag color="success">{tr("每天 {0} · 每库保留 {1} 份", hourLabel(data.schedule.hour), data.schedule.keep)}</Tag> : <Tag>{tr("未开启")}</Tag>}
        </Space>
        <Button size="small" disabled={disabled} onClick={() => setSchedule(data?.schedule ?? { hour: 3, keep: 7 })}>{tr("设置")}</Button>
      </div>
      <Typography.Text type="secondary">{tr("备份保存在服务器 {0}/backups，建议另行下载到本机。", dir)} {!redis && tr("备份不含账号及授权关系。")}</Typography.Text>
    </section>
    <section className={css.box}>
      <div className={css.runHeader}>
        <div className={css.heading}><Archive size={17} />{redis ? tr("RDB 快照") : tr("数据库备份")}</div>
        <Space wrap>
          {!redis && <Select aria-label={tr("备份来源库")} className={css.dbSelect} placeholder={tr("选择数据库")} value={source}
            options={names.map(value => ({ value }))} onChange={setSelected} />}
          <Button type="primary" disabled={disabled || !ready || (!redis && !source)}
            onClick={() => void run({ kind: "backup", name: redis ? "" : source })}>{tr("立即备份")}</Button>
        </Space>
      </div>
      <Table<Backup> size="small" rowKey="file" dataSource={backups} pagination={{ pageSize: 10, hideOnSinglePage: true }}
        scroll={{ x: 610 }} locale={{ emptyText: tr("暂无备份") }} columns={[
          { title: tr("备份时间"), render: (_, row) => <Tooltip title={row.file}>{new Date(row.modified * 1000).toLocaleString(getLocale())}</Tooltip> },
          { title: tr("范围"), render: (_, row) => redis ? tr("全部数据") : row.name },
          { title: tr("来源"), render: (_, row) => row.automatic ? tr("定时") : tr("手动") },
          { title: tr("大小"), render: (_, row) => formatFileSize(row.size) },
          { title: tr("操作"), align: "right", render: (_, row) => <Space>
            <Button size="small" icon={<Download size={14} />} disabled={disabled} loading={downloading === row.file}
              onClick={() => void download(row.file)}>{tr("下载")}</Button>
            <Button size="small" icon={<RotateCcw size={14}/>} disabled={disabled || !ready} onClick={() => {
              if (redis) confirm(tr("恢复此快照并覆盖 Redis 全部数据？"),
                tr("将先备份当前数据，再停止服务并用 {0} 替换全部数据库。现有连接会断开。", row.file),
                { kind: "restore", name: "", file: row.file }, true);
              else { setName(""); setRestore(row); }
            }}>{tr("恢复")}</Button>
            <Tooltip title={tr("删除备份")}><Button size="small" danger aria-label={tr("删除备份")} icon={<Trash2 size={14} />} disabled={disabled}
              onClick={() => confirm(tr("永久删除备份？"), row.file, { kind: "removeBackup", file: row.file }, true)} /></Tooltip>
          </Space> },
        ]} />
    </section>
    {restore && <ScopedModal open title={tr("恢复到新数据库")} okText={tr("创建并恢复")} cancelText={tr("取消")}
      onCancel={() => setRestore(undefined)} okButtonProps={{ disabled: disabled || !ready || !valid }}
      onOk={async () => { if (valid && await run({ kind: "restore", name, file: restore.file })) setRestore(undefined); }}>
      <div className={css.field}>
        <Typography.Text>{restore.file}</Typography.Text>
        <Input placeholder={tr("新数据库名称")} value={name} maxLength={22} onChange={e => setName(e.target.value)} />
        <Typography.Text type={name && !valid ? "danger" : "secondary"}>{names.includes(name) ? tr("数据库已存在，请换一个名字。") : nameHint()}</Typography.Text>
        <Alert type="info" title={tr("恢复后请按需授权新账号。")} showIcon
          description={engine === "mysql" ? tr("恢复存储过程和触发器后，请核对定义者和引用的库名。定时事件以注释保存在备份末尾，需核对后手动创建。") : tr("仅写入新建的数据库，原库保持不变。")} />
      </div>
    </ScopedModal>}
    {schedule && <ScopedModal open title={tr("定时备份")} okText={tr("保存")} cancelText={tr("取消")} onCancel={() => setSchedule(undefined)}
      okButtonProps={{ disabled: disabled || (schedule.hour >= 0 && (!schedule.keep || schedule.keep < 1 || schedule.keep > 90)) }}
      onOk={async () => {
        if (await run({ kind: "schedule", hour: schedule.hour, keep: schedule.hour < 0 ? 0 : schedule.keep! })) setSchedule(undefined);
      }}>
      <div className={css.field}>
        <Typography.Text>{tr("每天执行时间（服务器时区）")}</Typography.Text>
        <Select value={schedule.hour} options={[{ value: -1, label: tr("关闭定时备份") },
          ...Array.from({ length: 24 }, (_, value) => ({ value, label: hourLabel(value) }))]}
          onChange={hour => setSchedule({ ...schedule, hour })} />
        {schedule.hour >= 0 && <>
          <Typography.Text>{tr("每库保留份数（1 至 90）")}</Typography.Text>
          <InputNumber className={css.port} value={schedule.keep} min={1} max={90} precision={0}
            onChange={keep => setSchedule({ ...schedule, keep })} />
          <Alert type="info" showIcon title={redis ? tr("备份全部 Redis 数据") : tr("逐个备份列表中的数据库")}
            description={tr("由服务器 root 定时任务执行，请确保 Cron 已启动并支持 /etc/cron.d。服务停止时跳过，手动备份不会自动删除。")} />
        </>}
      </div>
    </ScopedModal>}
  </>;
}
