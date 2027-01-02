import { tr } from "../../i18n";
import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { Alert, App, Button, Form, Input, Space, Typography } from "antd";
import { usePanelData } from "../../hooks/usePanelData";
import type { ConnectionPayload } from "../../types";
import { appErrorMessage, errorText } from "../../utils/errors";
import { ScopedModal } from "../../utils/tabScopedModal";
import { PanelData } from "../PanelData";
import { changeProgram, readProgramLog, type ProgramDefinition, type ProgramEntry } from "./api";
import styles from "../ProgramsPanel.module.css";

type DialogProps = { connection: ConnectionPayload; onClose: () => void };

export function ProgramFormDialog({ connection, id, initial, onClose, onSaved }: DialogProps & {
  id: string; initial?: ProgramEntry; onSaved: () => Promise<void>;
}) {
  const [form] = Form.useForm<ProgramDefinition>();
  const formId = useId();
  const { message } = App.useApp();
  const [saving, setSaving] = useState<"save" | "run">();
  const [error, setError] = useState("");
  async function save(start: boolean) {
    if (saving) return;
    let program: ProgramDefinition;
    try {
      program = await form.validateFields();
    } catch {
      return;
    }
    setError("");
    setSaving(start ? "run" : "save");
    try {
      await changeProgram(connection, { type: initial ? "update" : "create", id, program });
    } catch (failure) {
      setError(errorText(failure));
      setSaving(undefined);
      return;
    }
    if (start) {
      try {
        await changeProgram(connection, { type: "start", id });
      } catch (failure) {
        message.error(tr("程序已保存，启动失败。 {0}", appErrorMessage(failure)));
      }
    }
    onClose();
    await onSaved();
  }
  return (
    <ScopedModal open title={initial ? tr("编辑程序") : tr("新建程序")} onCancel={onClose} closable={!saving}
      maskClosable={!saving} keyboard={!saving}
      footer={<Space>
        <Button disabled={Boolean(saving)} onClick={onClose}>{tr("取消")}</Button>
        <Button type={initial ? "primary" : "default"} loading={saving === "save"} disabled={saving === "run"}
          onClick={() => void save(false)}>{tr("保存")}</Button>
        {!initial && <Button type="primary" loading={saving === "run"} disabled={saving === "save"}
          onClick={() => void save(true)}>{tr("保存并启动")}</Button>}
      </Space>}>
      {error && <Alert showIcon type="error" title={appErrorMessage(error)} />}
      <Form form={form} name={formId} layout="vertical" autoComplete="off" disabled={Boolean(saving)}
        initialValues={{ name: "", command: "", workingDirectory: "", note: "", ...initial }}>
        <Form.Item name="name" label={tr("名称")} rules={[{ required: true, whitespace: true, message: tr("请输入程序名称") }]}>
          <Input autoComplete="off" maxLength={128} autoFocus />
        </Form.Item>
        <Form.Item name="command" label={tr("启动命令")} extra={tr("使用 /bin/sh 执行，请让程序在前台运行。")}
          rules={[{ required: true, whitespace: true, message: tr("请输入启动命令") }]}>
          <Input.TextArea autoComplete="off" className={styles.command} rows={3} placeholder="/usr/bin/python3 /opt/app/server.py" />
        </Form.Item>
        <Form.Item name="workingDirectory" label={tr("工作目录")} rules={[{
          validator: (_, value: string) => !value?.trim() || value.trim().startsWith("/")
            ? Promise.resolve() : Promise.reject(new Error(tr("请输入远端绝对路径"))),
        }]}>
          <Input autoComplete="off" placeholder={tr("默认为 /")} />
        </Form.Item>
        <Form.Item name="note" label={tr("备注")}>
          <Input.TextArea autoComplete="off" rows={2} maxLength={2048} />
        </Form.Item>
        {initial?.state === "running" && <Typography.Text type="secondary">{tr("启动命令和工作目录的修改将在下次启动时生效。")}</Typography.Text>}
      </Form>
    </ScopedModal>
  );
}

export function ProgramLogDialog({ connection, program, onClose }: DialogProps & { program: ProgramEntry }) {
  const load = useCallback(() => readProgramLog(connection, program.id), [connection, program.id]);
  const state = usePanelData(connection, load, { pollMs: 2000 });
  const view = useRef<HTMLPreElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    if (following.current && view.current) view.current.scrollTop = view.current.scrollHeight;
  }, [state.data?.text]);
  return (
    <ScopedModal open title={tr("运行日志 · {0}", program.name)} width={820} onCancel={onClose}
      footer={<Space><Typography.Text type="secondary">{tr("自动刷新 · 最近 64 KiB")}</Typography.Text><Button onClick={onClose}>{tr("关闭")}</Button></Space>}>
      <PanelData state={state} label={tr("正在读取运行日志")} layout="editor" empty={!state.data?.text ? tr("暂无运行日志") : undefined}>
        <pre className={styles.log} ref={view} tabIndex={0} aria-label={tr("程序运行日志")}
          onScroll={({ currentTarget: el }) => { following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 16; }}>
          {state.data?.text}
        </pre>
      </PanelData>
    </ScopedModal>
  );
}
