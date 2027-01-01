import { useCallback, useEffect, useRef, useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { Alert, App, Button, Empty, Input, Select, Space, Switch, Table, Tag, Typography } from "antd";
import { RefreshCw, ShieldCheck } from "lucide-react";
import type { AiConnectionIdRecord, AiPolicy } from "../types";
import { ScopedModal as Modal } from "../utils/tabScopedModal";
import { PanelLoading } from "./PanelData";

const modes = { off: "关闭管理", inspect: "只读巡检", operate: "日常运维", full: "完整管理", custom: "自定义" };
const legacy: AiPolicy = { mode: "off", raw: true, actions: [] };
type Operation = { name: string; label: string; kind: string; device: boolean; requires: string[] };
export function accessLabel(p = legacy) {
  if (p.raw) return p.mode === "off" ? "SSH / SFTP" : "管理 + SSH / SFTP";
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
      .then(v => setOptions(v.actions)).catch(e => message.error(String(e)));
  }
  async function save() {
    if (!snapshot || busy) return;
    setBusy(true);
    try {
      await invoke("set_ai_management", { id: snapshot.id, policy, expected: snapshot });
      setSnapshot(undefined);
      await refresh();
      message.success("本机管理权限已保存");
    } catch (e) { message.error(String(e)); }
    finally { setBusy(false); }
  }
  return <>
    <Button type="text" size="small" icon={<ShieldCheck size={14} />} disabled={disabled} onClick={open}>管理权限</Button>
    <Modal open={!!snapshot} title="管理权限" onCancel={() => setSnapshot(undefined)} onOk={() => void save()}
      confirmLoading={busy} okText="保存到本机" cancelText="取消" okButtonProps={{ disabled: policy.mode === "custom" && (!policy.actions.length || missing.length > 0) }}>
      <div className="mcp-create-id-form">
        <Typography.Text>{snapshot?.label} · 仅对本机生效{snapshot?.group !== undefined ? "，适用于分组当前和后续加入的服务器" : ""}</Typography.Text>
        <label>StarSSH 管理操作
          <Select value={policy.mode} options={Object.entries(modes).map(([value,label]) => ({value,label}))}
            onChange={mode => setPolicy({ ...policy, mode, actions: [] })} />
        </label>
        {policy.mode === "custom" && <Select mode="multiple" placeholder="选择允许的操作" optionFilterProp="label"
          options={options.map(o => ({ value: o.name, label: (o.device ? "本机 · " : "") + o.label + " · " + o.name }))}
          value={policy.actions} onChange={actions => setPolicy({ ...policy, actions })} />}
        {policy.mode === "custom" && missing.length > 0 && <Alert type="warning" showIcon
          title={"请同时选择所需的关联操作 " + missing.join("、")}
          action={<Button size="small" onClick={() => setPolicy({ ...policy, actions: policy.actions.concat(missing) })}>补齐操作</Button>} />}
        <Typography.Text type="secondary">
          {({ off: "不允许调用管理操作。", inspect: "仅查看状态与摘要。", operate: "允许巡检和日常启停等操作，日常操作无需再次确认。",
            full: "允许发起所有管理操作。敏感变更需要你在操作记录中核对。", custom: "只能发起所选操作。执行敏感变更前仍需核对。" })[policy.mode]}
        </Typography.Text>
        {(policy.mode === "custom" || policy.mode === "full") && <>
          <Space><Switch aria-label="本机资源" checked={!!policy.device} onChange={device => setPolicy({ ...policy, device })} />允许申请使用本机资源</Space>
          <Typography.Text type="secondary">涉及连接库、密钥、脚本、同步、文件传输、SSH 授权和应用更新。每次均需本机确认。</Typography.Text>
        </>}
        <Space><Switch aria-label="原始 SSH 和 SFTP" checked={policy.raw} onChange={raw => setPolicy({ ...policy, raw })} />原始 SSH / SFTP</Space>
        {policy.raw && <Alert showIcon type="warning" title="AI 可直接以登录账号执行命令和读写文件" description="原始 SSH 不受上方的管理范围和审批限制。只读巡检请关闭此项。旧版本已建立的连接请主动断开。" />}
      </div>
    </Modal>
  </>;
}

const fieldNames: Record<string, string> = {
  password: "登录密码", passphrase: "私钥口令", privateKeyPath: "本机私钥路径", localPath: "本机路径",
  certPath: "证书路径", keyPath: "密钥路径", targetPath: "导出位置", cloudflareToken: "Cloudflare API 令牌",
  email: "邮箱", directoryUrl: "ACME 目录 URL", zone: "托管根域名", region: "区域", accessId: "访问 ID",
  secret: "密钥", eabKid: "EAB 标识", eabHmac: "EAB 密钥",
};

const states = { planned: "已预检", waiting: "待确认", running: "执行中", succeeded: "已完成", partial: "部分完成", handedOff: "已转交桌面", failed: "失败", expired: "已过期", cancelled: "已取消", unknown: "需核实" };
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
    } catch(e) { if (sequence.current === id) setError(String(e)); }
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
    } catch (e) { message.error(String(e)); }
  }
  async function decide(approve: boolean) {
    if (!current || busy) return;
    setBusy(true);
    try {
      await invoke("management_review", { taskId: current.taskId, approve, confirmation, local });
      dismiss();
      await load();
    } catch(e) { message.error(String(e)); }
    finally { setBusy(false); }
  }
  return <section className="mcp-settings-card">
    <div className="mcp-card-header">
      <Typography.Text type="secondary">本机最近 120 条管理记录 · 变更计划 10 分钟后失效 · 不含原始 SSH 命令</Typography.Text>
      <Button icon={<RefreshCw size={14} />} onClick={() => void load()}>刷新</Button>
    </div>
    {error ? <Alert showIcon type="error" title="读取操作记录失败" description={error} /> :
      !rows ? <PanelLoading layout="cards" label="正在读取操作记录" /> : !rows.length ?
      <Empty description="暂无管理操作" /> : <Table<Task> size="small" rowKey="taskId" dataSource={rows} pagination={{pageSize: 10, hideOnSinglePage:true}}
        columns={[
          { title: "时间", render: (_,r) => new Date(r.created * 1000).toLocaleString() },
          { title: "目标", dataIndex: "target", ellipsis: true },
          { title: "操作", dataIndex: "label" },
          { title: "状态", render: (_,r) => <Tag color={r.state === "succeeded" ? "success" : r.state === "failed" ? "error" :
            r.state === "running" ? "processing" : ["waiting","unknown","partial"].includes(r.state) ? "warning" : "default"}>{states[r.state]}</Tag> },
          { title: "详情", render: (_,r) => r.state === "waiting" ? <Button type="primary" size="small" onClick={() => { setConfirmation(""); setCurrent(r); }}>核对变更</Button> : r.detail || "—" },
        ]} />}
    <Modal open={!!current} width={640} title="核对 AI 请求的变更" onCancel={() => { if (!busy) dismiss(); }}
      footer={<Space>
        <Button disabled={busy} onClick={() => void decide(false)}>拒绝</Button>
        <Button type="primary" danger loading={busy} disabled={!!current?.confirmation && confirmation !== current.confirmation} onClick={() => void decide(true)}>确认执行</Button>
      </Space>}>
      <Alert showIcon type="warning" title={current?.label} description={current?.target} />
      <pre className="mcp-config-code">{JSON.stringify({ 影响: current?.preview, 参数: current?.args }, null, 2)}</pre>
      {current?.fields && <div className="mcp-create-id-form">
        <Typography.Text type="secondary">下列信息仅在本机填入，不返回给 AI。可选项可留空。下载和导出请指定新的文件或目录名。</Typography.Text>
        {current.fields.split(" ").map(field => {
          const key = field.replace("?", "");
          const Control = /secret|token|password|hmac|passphrase/i.test(key) ? Input.Password : Input;
          return <div key={key}>
            <label htmlFor={"approval-" + key}>{fieldNames[key] ?? key}{field.endsWith("?") && "（可选）"}</label>
            <Space.Compact block>
              <Control id={"approval-" + key} autoComplete="off" value={local[key] ?? ""}
                onChange={e => setLocal({ ...local, [key]: e.target.value })} />
              {key.endsWith("Path") && <Button onClick={() => void browse(key)}>选择文件</Button>}
              {key === "localPath" && current.action === "file.upload" && <Button onClick={() => void browse(key, true)}>选择目录</Button>}
            </Space.Compact>
          </div>;
        })}
      </div>}
      {current?.confirmation && <label>输入完整名称「{current.confirmation}」以确认本次请求
        <Input autoComplete="off" value={confirmation} onChange={e => setConfirmation(e.target.value)} />
      </label>}
    </Modal>
  </section>;
}
