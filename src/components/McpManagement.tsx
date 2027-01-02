import { errorText } from "../utils/errors";
import { getLocale, localizeMessage, tr } from "../i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { Alert, App, Button, Empty, Input, Space, Table, Tag, Typography } from "antd";
import { RefreshCw } from "lucide-react";
import { ScopedModal as Modal } from "../utils/tabScopedModal";
import { PanelLoading } from "./PanelData";

const fieldNames: Record<string, string> = {
  get password() { return tr("登录密码"); }, get passphrase() { return tr("私钥口令"); }, get privateKeyPath() { return tr("本机私钥路径"); }, get localPath() { return tr("本机路径"); },
  get certPath() { return tr("证书路径"); }, get keyPath() { return tr("密钥路径"); }, get targetPath() { return tr("导出位置"); }, get cloudflareToken() { return tr("Cloudflare API 令牌"); },
  get email() { return tr("邮箱"); }, get directoryUrl() { return tr("ACME 目录 URL"); }, get zone() { return tr("托管根域名"); }, get region() { return tr("区域"); }, get accessId() { return tr("访问 ID"); },
  get secret() { return tr("密钥"); }, get eabKid() { return tr("EAB 标识"); }, get eabHmac() { return tr("EAB 密钥"); },
};

const states = { get planned() { return tr("已预检"); }, get waiting() { return tr("待确认"); }, get running() { return tr("执行中"); }, get succeeded() { return tr("已完成"); }, get partial() { return tr("部分完成"); }, get handedOff() { return tr("已转交桌面"); }, get failed() { return tr("失败"); }, get expired() { return tr("已过期"); }, get cancelled() { return tr("已取消"); }, get unknown() { return tr("需核实"); } };
type Task = { taskId: string; action: string; label: string; target: string; state: keyof typeof states;
  detail: string; args?: unknown; preview?: unknown; created: number; confirmation?: string; fields?: string };

export function ManagementTasks({ active }: {active: boolean}) {
  const { message } = App.useApp();
  const [rows, setRows] = useState<Task[]>();
  const [error, setError] = useState("");
  const [current, setCurrent] = useState<Task>();
  const [local, setLocal] = useState<Record<string,string>>({});
  const dismiss = () => { setCurrent(undefined); setLocal({}); setConfirmation(""); };
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const sequence = useRef(0);
  const load = useCallback(async () => {
    const id = ++sequence.current;
    try {
      const list = await invoke<Task[]>("management_tasks");
      if (sequence.current === id) { setRows(list); setError(""); }
    } catch(e) { if (sequence.current === id) setError(errorText(e)); }
  }, []);
  useEffect(() => {
    if (!active) return;
    void load();
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, 4000);
    return () => { sequence.current++; window.clearInterval(timer); };
  }, [load, active]);
  const taskRef = useRef(current?.taskId);
  taskRef.current = current?.taskId;
  async function browse(key: string, directory = false) {
    if (!current) return;
    try {
      const output = current.action.endsWith(".export") || current.action === "file.download";
      const path = output ? await save() : await open({ multiple: false, directory });
      if (path && taskRef.current === current.taskId) setLocal(prev => ({ ...prev, [key]: path }));
    } catch (e) { message.error(localizeMessage(errorText(e))); }
  }
  async function decide(approve: boolean) {
    if (!current || busy) return;
    setBusy(true);
    try {
      await invoke("management_review", { taskId: current.taskId, approve, confirmation, local });
      dismiss();
      await load();
    } catch(e) { message.error(localizeMessage(errorText(e))); }
    finally { setBusy(false); }
  }
  const preview = current?.preview;
  const warning = preview && typeof preview === "object" && "warning" in preview && typeof preview.warning === "string"
    ? localizeMessage(preview.warning) : undefined;
  return <section className="mcp-settings-card">
    <div className="mcp-card-header">
      <Typography.Text type="secondary">{tr("本机最近 120 条管理记录 · 变更计划 10 分钟后失效 · 不含原始 SSH 命令")}</Typography.Text>
      <Button icon={<RefreshCw size={14} />} onClick={() => void load()}>{tr("刷新")}</Button>
    </div>
    {error ? <Alert showIcon type="error" title={tr("读取操作记录失败")} description={localizeMessage(error)} /> :
      !rows ? <PanelLoading layout="cards" label={tr("正在读取操作记录")} /> : !rows.length ?
      <Empty description={tr("暂无管理操作")} /> : <Table<Task> className="mcp-management-tasks" size="small" rowKey="taskId" dataSource={rows} pagination={{pageSize: 10, hideOnSinglePage:true}}
        columns={[
          { title: tr("时间"), render: (_,r) => new Date(r.created * 1000).toLocaleString(getLocale()) },
          { title: tr("目标"), dataIndex: "target", ellipsis: true },
          { title: tr("操作"), dataIndex: "label", render: localizeMessage },
          { title: tr("状态"), render: (_,r) => <Tag color={r.state === "succeeded" ? "success" : r.state === "failed" ? "error" :
            r.state === "running" ? "processing" : ["waiting","unknown","partial"].includes(r.state) ? "warning" : "default"}>{states[r.state]}</Tag> },
          { title: tr("详情"), render: (_,r) => r.state === "waiting" ? <Button type="primary" size="small" onClick={() => { setConfirmation(""); setCurrent(r); }}>{tr("核对变更")}</Button> : r.detail ? localizeMessage(r.detail.trimEnd()) : "—" },
        ]} />}
    <Modal open={!!current} width={640} title={tr("核对 AI 请求的变更")} onCancel={() => { if (!busy) dismiss(); }}
      footer={<Space>
        <Button disabled={busy} onClick={() => void decide(false)}>{tr("拒绝")}</Button>
        <Button type="primary" danger loading={busy} disabled={!!current?.confirmation && confirmation !== current.confirmation} onClick={() => void decide(true)}>{tr("确认执行")}</Button>
      </Space>}>
      <Alert showIcon type="warning" title={current && localizeMessage(current.label)}
        description={<>{current?.target}{warning && <div>{warning}</div>}</>} />
      <pre className="mcp-config-code">{JSON.stringify({ [tr("影响")]: current?.preview, [tr("参数")]: current?.args }, null, 2)}</pre>
      {current?.fields && <div className="mcp-create-id-form">
        <Typography.Text type="secondary">{tr("下列信息仅在本机填入，不返回给 AI。可选项可留空。下载和导出请指定新的文件或目录名。")}</Typography.Text>
        {current.fields.split(" ").map(field => {
          const key = field.replace("?", "");
          const Control = /secret|token|password|hmac|passphrase/i.test(key) ? Input.Password : Input;
          return <div key={key}>
            <label htmlFor={"approval-" + key}>{fieldNames[key] ?? key}{field.endsWith("?") && " " + tr("（可选）")}</label>
            <Space.Compact block>
              <Control id={"approval-" + key} autoComplete="off" value={local[key] ?? ""}
                onChange={e => setLocal({ ...local, [key]: e.target.value })} />
              {key.endsWith("Path") && <Button onClick={() => void browse(key)}>{tr("选择文件")}</Button>}
              {key === "localPath" && current.action === "file.upload" && <Button onClick={() => void browse(key, true)}>{tr("选择目录")}</Button>}
            </Space.Compact>
          </div>;
        })}
      </div>}
      {current?.confirmation && <label>{tr("输入完整名称「{0}」以确认本次请求", current.confirmation)}
        <Input autoComplete="off" value={confirmation} onChange={e => setConfirmation(e.target.value)} />
      </label>}
    </Modal>
  </section>;
}
