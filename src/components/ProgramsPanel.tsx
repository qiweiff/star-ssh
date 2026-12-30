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
  running: ["运行中", "success"],
  stopped: ["已停止", "default"],
  starting: ["启动中", "processing"],
  stopping: ["停止中", "processing"],
  failed: ["运行失败", "error"],
  unknown: ["未知", "default"],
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
  const unavailable = data && (!data.manager ? "远端未运行 systemd 或 OpenRC，无法管理程序。"
    : !data.canManage ? "管理系统服务需要使用 root 身份连接。" : undefined);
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
      title: `删除「${program.name}」？`,
      content: "程序将停止，服务配置和运行日志也会删除。",
      okText: "删除",
      okButtonProps: { danger: true },
      cancelText: "取消",
      onOk: () => control(program.id, "delete"),
    });
  }

  const columns: ColumnsType<ProgramEntry> = [
    {
      title: "程序名称", dataIndex: "name", width: "30%",
      render: (_, program) => (
        <div className={styles.identity}>
          <Typography.Text strong ellipsis={{ tooltip: program.name }}>{program.name}</Typography.Text>
          {program.note && <Typography.Text type="secondary" ellipsis={{ tooltip: program.note }}>{program.note}</Typography.Text>}
        </div>
      ),
    },
    {
      title: "状态", dataIndex: "state", width: 95,
      render: (value: ProgramEntry["state"], program) => (
        <Tooltip title={program.stateError}><Tag color={states[value][1]}>{states[value][0]}</Tag></Tooltip>
      ),
    },
    {
      title: "启动命令", dataIndex: "command", ellipsis: { showTitle: false },
      render: (command: string) => (
        <Typography.Text className={styles.command} ellipsis={{ tooltip: command }}>{command}</Typography.Text>
      ),
    },
    {
      title: "操作", key: "actions", width: 250,
      render: (_, program) => {
        const running = program.state === "running";
        const transition = program.state === "starting" || program.state === "stopping";
        const toggle = running ? "stop" : "start";
        const pending = busy?.id === program.id ? busy.type : undefined;
        return (
          <Space size={4}>
            <Button size="small" icon={running ? <Square size={13} /> : <Play size={13} />}
              loading={pending === toggle} disabled={!controlsEnabled || transition}
              onClick={() => void control(program.id, toggle)}>{running ? "停止" : "启动"}</Button>
            <Button size="small" icon={<RotateCw size={13} />} loading={pending === "restart"}
              disabled={!controlsEnabled || transition} onClick={() => void control(program.id, "restart")}>重启</Button>
            <Button size="small" icon={<FileText size={13} />} onClick={() => setLogs(program)}>日志</Button>
            <Dropdown trigger={["click"]} disabled={!controlsEnabled} menu={{
              items: [{ key: "edit", label: "编辑" }, { key: "delete", label: "删除", danger: true }],
              onClick: ({ key }) => key === "edit" ? setDraft({ id: program.id, initial: program }) : remove(program),
            }}>
              <Button size="small" aria-label={`${program.name}的更多操作`} icon={<MoreHorizontal size={15} />} />
            </Dropdown>
          </Space>
        );
      },
    },
  ];

  return (
    <section className={`workspace-panel ${styles.panel}`} aria-label="程序列表">
      <div className={styles.toolbar}>
        <Space>
          <Button type="primary" icon={<Plus size={15} />} disabled={!controlsEnabled}
            onClick={() => setDraft({ id: crypto.randomUUID() })}>新建程序</Button>
          <Tooltip title="刷新程序列表">
            <Button aria-label="刷新程序列表" icon={<RefreshCw size={15} />} loading={state.loading}
              onClick={() => void state.refresh()} />
          </Tooltip>
        </Space>
        {data?.manager && <Typography.Text type="secondary">服务管理器 · {data.manager === "openrc" ? "OpenRC" : "systemd"}</Typography.Text>}
      </div>
      {unavailable && <Alert showIcon type="warning" title={unavailable} />}
      <PanelData state={state} label="正在读取程序列表" skeletonColumns={columns} empty={!data?.programs.length && !unavailable ? "尚未添加程序" : undefined}>
        {Boolean(data?.programs.length) && <Table<ProgramEntry> rowKey="id" size="small" tableLayout="fixed"
          columns={columns} dataSource={data?.programs} pagination={false} scroll={{ x: 680 }} />}
      </PanelData>
      {draft && <ProgramFormDialog key={draft.id} connection={connection} id={draft.id} initial={draft.initial}
        onClose={() => setDraft(undefined)} onSaved={state.refresh} />}
      {logs && <ProgramLogDialog key={logs.id} connection={connection} program={logs} onClose={() => setLogs(undefined)} />}
    </section>
  );
}
