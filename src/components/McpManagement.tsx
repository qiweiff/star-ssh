import { errorText } from "../utils/errors";
import { listSeparator, getLocale, localizeMessage, tr } from "../i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { Alert, App, Button, Empty, Input, Select, Space, Switch, Table, Tag, Typography } from "antd";
import { RefreshCw, ShieldCheck } from "lucide-react";
import type { AiConnectionIdRecord, AiPolicy } from "../types";
import { ScopedModal as Modal } from "../utils/tabScopedModal";
import { aiConnectionLabel } from "../utils/connections";
import { PanelLoading } from "./PanelData";

const modes = { get off() { return tr("关闭管理"); }, get inspect() { return tr("只读巡检"); }, get operate() { return tr("日常运维"); }, get full() { return tr("完整管理"); }, get custom() { return tr("自定义"); } };
const legacy: AiPolicy = { mode: "off", raw: true, actions: [] };
type Operation = { name: string; label: string; kind: string; device: boolean; requires: string[] };
export function accessLabel(p = legacy) {
  if (p.raw) return p.mode === "off" ? "SSH / SFTP" : tr("管理 + SSH / SFTP");
  return modes[p.mode];
}

export function AccessButton({ item, refresh, disabled }: {
  item: AiConnectionIdRecord; refresh: () => Promise<void>; disabled: boolean;
}) {
  const { message } = App.useApp();
  const [snapshot, setSnapshot] = useState<AiConnectionIdRecord>();
  const [policy, setPolicy] = useState<AiPolicy>(legacy);
  const [options, setOptions] = useState<Operation[]>([]);
  const [busy, setBusy] = useState(false);
  const prerequisites = options.filter(o => policy.actions.includes(o.name)).flatMap(o => o.requires);
  const missing = [...new Set(prerequisites.filter(n => !policy.actions.includes(n)))];
  function open() {
    setSnapshot(item);
    setPolicy(item.management ?? legacy);
    void invoke<{ actions: Operation[] }>("management_options")
      .then(v => setOptions(v.actions)).catch(e => message.error(localizeMessage(errorText(e))));
  }
  async function save() {
    if (!snapshot || busy) return;
    setBusy(true);
    try {
      await invoke("set_ai_management", { id: snapshot.id, policy, expected: snapshot });
      setSnapshot(undefined);
      await refresh();
      message.success(tr("本机管理权限已保存"));
    } catch (e) { message.error(localizeMessage(errorText(e))); }
    finally { setBusy(false); }
  }
  return <>
    <Button type="text" size="small" icon={<ShieldCheck size={14} />} disabled={disabled} onClick={open}>{tr("管理权限")}</Button>
    <Modal open={!!snapshot} title={tr("管理权限")} onCancel={() => setSnapshot(undefined)} onOk={() => void save()}
      confirmLoading={busy} okText={tr("保存到本机")} cancelText={tr("取消")} okButtonProps={{ disabled: policy.mode === "custom" && (!policy.actions.length || missing.length > 0) }}>
      <div className="mcp-create-id-form">
        <Typography.Text>{snapshot && aiConnectionLabel(snapshot)} {snapshot?.group !== undefined ? tr("· 仅对本机生效，适用于分组当前和后续加入的服务器") : tr("· 仅对本机生效")}</Typography.Text>
        <label>{tr("StarSSH 管理操作")}
          <Select value={policy.mode} options={Object.entries(modes).map(([value,label]) => ({value,label}))}
            onChange={mode => setPolicy({ ...policy, mode, actions: [] })} />
        </label>
        {policy.mode === "custom" && <Select mode="multiple" placeholder={tr("选择允许的操作")} optionFilterProp="label"
          options={options.map(o => ({ value: o.name, label: (o.device ? tr("本机 ·") + " " : "") + localizeMessage(o.label) + " · " + o.name }))}
          value={policy.actions} onChange={actions => setPolicy({ ...policy, actions })} />}
        {policy.mode === "custom" && missing.length > 0 && <Alert type="warning" showIcon
          title={tr("请同时选择所需的关联操作") + " " + missing.join(listSeparator())}
          action={<Button size="small" onClick={() => setPolicy({ ...policy, actions: policy.actions.concat(missing) })}>{tr("补齐操作")}</Button>} />}
        <Typography.Text type="secondary">
          {({ off: tr("不允许调用管理操作。"), inspect: tr("仅查看状态与摘要。"), operate: tr("允许巡检和日常启停等操作，日常操作无需再次确认。"),
            full: tr("允许发起所有管理操作。敏感变更需要你在操作记录中核对。"), custom: tr("只能发起所选操作。执行敏感变更前仍需核对。") })[policy.mode]}
        </Typography.Text>
        {(policy.mode === "custom" || policy.mode === "full") && <>
          <Space><Switch aria-label={tr("本机资源")} checked={!!policy.device} onChange={device => setPolicy({ ...policy, device })} />{tr("允许申请使用本机资源")}</Space>
          <Typography.Text type="secondary">{tr("涉及连接库、密钥、脚本、同步、文件传输、SSH 授权和应用更新。每次均需本机确认。")}</Typography.Text>
        </>}
        <Space><Switch aria-label={tr("原始 SSH 和 SFTP")} checked={policy.raw} onChange={raw => setPolicy({ ...policy, raw })} />{tr("原始 SSH / SFTP")}</Space>
        {policy.raw && <Alert showIcon type="warning" title={tr("AI 可直接以登录账号执行命令和读写文件")} description={tr("原始 SSH 不受上方的管理范围和审批限制。只读巡检请关闭此项。旧版本已建立的连接请主动断开。")} />}
      </div>
    </Modal>
  </>;
}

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
