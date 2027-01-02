import { localizeMessage, tr } from "../i18n";
import { useCallback, useState } from "react";
import { Alert, App, Button, Dropdown, Space, Table, Tag, Tooltip, Typography } from "antd";
import { FileText, MoreHorizontal, Play, Plus, RefreshCw, RotateCw, Square } from "lucide-react";
import type { ColumnsType } from "antd/es/table";
import { usePanelData } from "../hooks/usePanelData";
import type { ConnectionPayload } from "../types";
import { appErrorMessage } from "../utils/errors";
import { useScopedModal } from "../utils/tabScopedModal";
import { PanelData } from "./PanelData";
import { changeProgram, listPrograms, type ProgramControl, type ProgramEntry } from "./programs/api";
import { ProgramFormDialog, ProgramLogDialog } from "./programs/ProgramDialogs";
import styles from "./ProgramsPanel.module.css";

const states = {
  get running() { return [tr("运行中"), "success"] as const; },
  get stopped() { return [tr("已停止"), "default"] as const; },
  get starting() { return [tr("启动中"), "processing"] as const; },
  get stopping() { return [tr("停止中"), "processing"] as const; },
  get failed() { return [tr("运行失败"), "error"] as const; },
  get unknown() { return [tr("未知"), "default"] as const; },
} as const;

export function ProgramsPanel({ connection }: { connection: ConnectionPayload }) {
  const { message } = App.useApp();
  const modal = useScopedModal();
  const load = useCallback(() => listPrograms(connection), [connection]);
  const state = usePanelData(connection, load, { pollMs: 5000 });
  const [draft, setDraft] = useState<{ id: string; initial?: ProgramEntry }>();
  const [logs, setLogs] = useState<ProgramEntry>();
  const [busy, setBusy] = useState<{ id: string; type: ProgramControl }>();
  const data = state.data;
  const unavailable = data && (!data.manager ? tr("远端未运行 systemd 或 OpenRC，无法管理程序。")
    : !data.canManage ? tr("管理系统服务需要使用 root 身份连接。") : undefined);
  const controlsEnabled = Boolean(data?.canManage && data.manager) && !busy;

  async function control(id: string, type: ProgramControl) {
    setBusy({ id, type });
    try {
      await changeProgram(connection, { id, type });
    } catch (error) {
      message.error(appErrorMessage(error));
    } finally {
      await state.refresh();
      setBusy(undefined);
    }
  }

  function remove(program: ProgramEntry) {
    modal.confirm({
      title: tr("删除「{0}」？", program.name),
      content: tr("程序将停止，服务配置和运行日志也会删除。"),
      okText: tr("删除"),
      okButtonProps: { danger: true },
      cancelText: tr("取消"),
      onOk: () => control(program.id, "delete"),
    });
  }

  const columns: ColumnsType<ProgramEntry> = [
    {
      title: tr("程序名称"), dataIndex: "name", width: "25%",
      render: (_, program) => (
        <div className={styles.identity}>
          <Typography.Text strong ellipsis={{ tooltip: program.name }}>{program.name}</Typography.Text>
          {program.note && <Typography.Text type="secondary" ellipsis={{ tooltip: program.note }}>{program.note}</Typography.Text>}
        </div>
      ),
    },
    {
      title: tr("状态"), dataIndex: "state", width: 118,
      render: (value: ProgramEntry["state"], program) => (
        <Tooltip title={program.stateError && localizeMessage(program.stateError)}><Tag color={states[value][1]}>{states[value][0]}</Tag></Tooltip>
      ),
    },
    {
      title: tr("启动命令"), dataIndex: "command",
      render: (command: string) => (
        <Typography.Text className={styles.command} ellipsis={{ tooltip: command }}>{command}</Typography.Text>
      ),
    },
    {
      title: tr("操作"), key: "actions", width: 266,
      render: (_, program) => {
        const running = program.state === "running";
        const transition = program.state === "starting" || program.state === "stopping";
        const toggle = running ? "stop" : "start";
        const pending = busy?.id === program.id ? busy.type : undefined;
        return (
          <Space size={4} wrap>
            <Button size="small" icon={running ? <Square size={13} /> : <Play size={13} />}
              loading={pending === toggle} disabled={!controlsEnabled || transition}
              onClick={() => void control(program.id, toggle)}>{running ? tr("停止") : tr("启动")}</Button>
            <Button size="small" icon={<RotateCw size={13} />} loading={pending === "restart"}
              disabled={!controlsEnabled || transition} onClick={() => void control(program.id, "restart")}>{tr("重启")}</Button>
            <Button size="small" icon={<FileText size={13} />} onClick={() => setLogs(program)}>{tr("日志")}</Button>
            <Dropdown trigger={["click"]} disabled={!controlsEnabled} menu={{
              items: [{ key: "edit", label: tr("编辑") }, { key: "delete", label: tr("删除"), danger: true }],
              onClick: ({ key }) => key === "edit" ? setDraft({ id: program.id, initial: program }) : remove(program),
            }}>
              <Button size="small" aria-label={tr("{0}的更多操作", program.name)} icon={<MoreHorizontal size={15} />} />
            </Dropdown>
          </Space>
        );
      },
    },
  ];

  return (
    <section className={`workspace-panel ${styles.panel}`} aria-label={tr("程序列表")}>
      <div className={styles.toolbar}>
        <Space>
          <Button type="primary" icon={<Plus size={15} />} disabled={!controlsEnabled}
            onClick={() => setDraft({ id: crypto.randomUUID() })}>{tr("新建程序")}</Button>
          <Tooltip title={tr("刷新程序列表")}>
            <Button aria-label={tr("刷新程序列表")} icon={<RefreshCw size={15} />} loading={state.loading}
              onClick={() => void state.refresh()} />
          </Tooltip>
        </Space>
        {data?.manager && <Typography.Text type="secondary">{tr("服务管理器 ·")} {data.manager === "openrc" ? "OpenRC" : "systemd"}</Typography.Text>}
      </div>
      {unavailable && <Alert showIcon type="warning" title={unavailable} />}
      <PanelData state={state} label={tr("正在读取程序列表")} skeletonColumns={columns} empty={!data?.programs.length && !unavailable ? tr("尚未添加程序") : undefined}>
        {Boolean(data?.programs.length) && <Table<ProgramEntry> rowKey="id" size="small" tableLayout="fixed"
          columns={columns} dataSource={data?.programs} pagination={false} scroll={{ x: 640 }} />}
      </PanelData>
      {draft && <ProgramFormDialog key={draft.id} connection={connection} id={draft.id} initial={draft.initial}
        onClose={() => setDraft(undefined)} onSaved={state.refresh} />}
      {logs && <ProgramLogDialog key={logs.id} connection={connection} program={logs} onClose={() => setLogs(undefined)} />}
    </section>
  );
}
