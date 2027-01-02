import { useId, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { App, Button, Checkbox, Input, Switch, Tag, Typography } from "antd";
import { CircleOff, Monitor, ScanEye, Search, ShieldCheck, SlidersHorizontal, SquareTerminal, TriangleAlert, Wrench } from "lucide-react";
import { usePanelData } from "../hooks/usePanelData";
import { listSeparator, localizeMessage, tr } from "../i18n";
import type { AiConnectionIdRecord, AiPolicy } from "../types";
import { aiConnectionLabel } from "../utils/connections";
import { appErrorMessage } from "../utils/errors";
import { ScopedModal as Modal } from "../utils/tabScopedModal";
import { PanelData } from "./PanelData";

const legacy: AiPolicy = { mode: "off", raw: true, actions: [] };
const modes = {
  off: { icon: CircleOff, label: () => tr("关闭管理"), hint: () => tr("不允许调用 StarSSH 管理操作") },
  inspect: { icon: ScanEye, label: () => tr("只读巡检"), hint: () => tr("仅查看状态和摘要") },
  operate: { icon: Wrench, label: () => tr("日常运维"), hint: () => tr("允许巡检和日常启停，无需逐次确认") },
  full: { icon: ShieldCheck, label: () => tr("完整管理"), hint: () => tr("可发起全部管理操作，敏感变更需确认") },
  custom: { icon: SlidersHorizontal, label: () => tr("自定义"), hint: () => tr("逐项授权，敏感变更仍需确认") },
};

export function accessLabel(p = legacy) {
  if (p.raw) return p.mode === "off" ? "SSH / SFTP" : tr("管理 + SSH / SFTP");
  return modes[p.mode].label();
}

function ModeList({ mode, onChange }: { mode: AiPolicy["mode"]; onChange: (mode: AiPolicy["mode"]) => void }) {
  const name = useId();
  return <div role="radiogroup" aria-labelledby={name}>
    <div id={name} className="mcp-access-caption">{tr("StarSSH 管理操作")}</div>
    <div className="mcp-access-modes">
      {(Object.keys(modes) as AiPolicy["mode"][]).map(value => {
        const { icon: Icon, label, hint } = modes[value];
        return <label key={value} className="mcp-access-mode">
          <Icon size={17} aria-hidden />
          <strong>{label()}</strong>
          <small>{hint()}</small>
          <input type="radio" name={name} value={value} checked={mode === value} onChange={() => onChange(value)} />
        </label>;
      })}
    </div>
  </div>;
}

function rawWarning(policy: AiPolicy, snapshot: AiConnectionIdRecord) {
  if (!policy.raw) return (snapshot.management ?? legacy).raw ? tr("旧版本已建立的 SSH 连接请手动断开。") : "";
  if (!snapshot.enabled) return tr("在本机启用此 ID 后，AI 可通过 SSH 执行命令和读写文件，无需管理审批。");
  if (policy.mode === "off") return tr("管理已关闭，AI 仍能通过 SSH 操作服务器，无需管理审批。");
  if (policy.mode === "inspect") return tr("当前并非只读。AI 仍可通过 SSH 执行命令和读写文件，无需管理审批。");
  return tr("原始 SSH 不受管理权限和审批限制。");
}

function Notice({ text }: { text: string }) {
  return text && <div className="mcp-access-warning" role="status">
    <TriangleAlert size={16} aria-hidden /><span>{text}</span>
  </div>;
}

type Operation = { name: string; label: string; device: boolean; requires: string[] };
async function loadOperations() {
  const { actions } = await invoke<{ actions: Operation[] }>("management_options");
  return actions;
}

function ActionList({ options, selected, onChange }: {
  options: Operation[]; selected: string[]; onChange: (names: string[]) => void;
}) {
  const [search, setSearch] = useState("");
  const [onlySelected, setOnlySelected] = useState(false);
  const term = search.trim().toLowerCase();
  const checked = new Set(selected);
  const matches = options.filter(o => (!onlySelected || checked.has(o.name)) &&
    (!term || o.name.toLowerCase().includes(term) || localizeMessage(o.label).toLowerCase().includes(term)));

  return <>
    <div className="mcp-access-filter">
      <Input prefix={<Search size={15} aria-hidden />} allowClear placeholder={tr("搜索操作名称或标识")}
        aria-label={tr("搜索操作名称或标识")} value={search} onChange={e => setSearch(e.target.value)} />
      <Checkbox checked={onlySelected} onChange={e => setOnlySelected(e.target.checked)}>
        {tr("只看已选（{0}）", selected.length)}
      </Checkbox>
    </div>
    <div className="mcp-access-actions" role="group" aria-label={tr("选择允许的操作")}>
      {matches.map(o => <Checkbox key={o.name} className="mcp-access-action" checked={checked.has(o.name)}
        onChange={e => onChange(e.target.checked ? [...selected, o.name] : selected.filter(name => name !== o.name))}>
        {o.device && <span className="mcp-access-local">{tr("本机 ·")} </span>}{localizeMessage(o.label)}
        <code>{o.name}</code>
      </Checkbox>)}
      {!matches.length && <span>{tr("没有匹配的操作")}</span>}
    </div>
  </>;
}

export function AccessButton({ item, refresh, disabled }: {
  item: AiConnectionIdRecord; refresh: () => Promise<void>; disabled: boolean;
}) {
  const { message } = App.useApp();
  const [snapshot, setSnapshot] = useState<AiConnectionIdRecord>();
  const [policy, setPolicy] = useState<AiPolicy>(legacy);
  const [busy, setBusy] = useState(false);
  const custom = policy.mode === "custom";
  const catalog = usePanelData(snapshot && custom ? snapshot.id : undefined, loadOperations);
  const options = catalog.data ?? [];
  const selected = options.filter(o => policy.actions.includes(o.name));
  const missing = [...new Set(selected.flatMap(o => o.requires).filter(name => !policy.actions.includes(name)))];
  // Keep removed actions visible for review, never silently drop a saved grant.
  const unknown = policy.actions.filter(name => !options.some(o => o.name === name));
  const invalid = custom && (!catalog.loaded || !policy.actions.length || !!missing.length || !!unknown.length);
  const warning = rawWarning(policy, snapshot ?? item);

  function open() {
    setSnapshot(item);
    setPolicy(item.management ?? legacy);
  }

  async function save() {
    if (!snapshot || busy || invalid) return;
    setBusy(true);
    try {
      // Preserve the custom selection while comparing modes, only save the active grant.
      const grant = custom ? policy : { ...policy, actions: [] };
      await invoke("set_ai_management", { id: snapshot.id, policy: grant, expected: snapshot });
      setSnapshot(undefined);
      await refresh();
      message.success(tr("本机管理权限已保存"));
    } catch (e) { message.error(appErrorMessage(e)); }
    finally { setBusy(false); }
  }

  return <>
    <Button type="text" size="small" icon={<ShieldCheck size={14} />} disabled={disabled || busy} onClick={open}>{tr("管理权限")}</Button>
    <Modal open={!!snapshot} centered width={576} className="mcp-access-modal" destroyOnHidden
      title={<div className="mcp-access-title">
        <span className="mcp-access-emblem"><ShieldCheck size={22} aria-hidden /></span>
        <div>
          {tr("管理权限")}
          <div className="mcp-access-scope">
            <Typography.Text ellipsis={{ tooltip: true }}>{snapshot && aiConnectionLabel(snapshot)}</Typography.Text>
            {snapshot && !snapshot.enabled && <Tag>{tr("本机未授权")}</Tag>}
            <span>{snapshot?.group !== undefined ? tr("· 仅对本机生效，适用于分组当前和后续加入的服务器") : tr("· 仅对本机生效")}</span>
          </div>
        </div>
      </div>}
      onCancel={() => { if (!busy) setSnapshot(undefined); }} onOk={() => void save()} confirmLoading={busy}
      okText={tr("保存到本机")} cancelText={tr("取消")} okButtonProps={{ disabled: invalid }} cancelButtonProps={{ disabled: busy }}>
      <div className="mcp-access-fields" inert={busy}>
        <ModeList mode={policy.mode} onChange={mode => setPolicy({ ...policy, mode })} />
        {(custom || policy.mode === "full") && <div className="mcp-access-card">
          {custom && <div className="mcp-access-custom">
            <PanelData state={catalog} layout="list">
              <ActionList options={options} selected={policy.actions} onChange={actions => setPolicy({ ...policy, actions })} />
              {!policy.actions.length && <small>{tr("请至少选择一项操作")}</small>}
              {unknown.length > 0 && <div className="mcp-access-dependency">
                {tr("以下操作已不可用")} {unknown.join(listSeparator())}
                <Button size="small" onClick={() => setPolicy({ ...policy, actions: policy.actions.filter(n => !unknown.includes(n)) })}>{tr("移除")}</Button>
              </div>}
              {missing.length > 0 && <div className="mcp-access-dependency">
                {tr("请同时选择所需的关联操作")} {missing.join(listSeparator())}
                <Button size="small" onClick={() => setPolicy({ ...policy, actions: policy.actions.concat(missing) })}>{tr("补齐操作")}</Button>
              </div>}
            </PanelData>
          </div>}
          <label className="mcp-access-switch">
            <Monitor size={17} aria-hidden />
            <span><strong>{tr("允许申请使用本机资源")}</strong>
              <small>{tr("涉及连接库、密钥、脚本、同步、文件传输、SSH 授权和应用更新。每次均需本机确认。")}</small></span>
            <Switch aria-label={tr("本机资源")} checked={!!policy.device} onChange={device => setPolicy({ ...policy, device })} />
          </label>
          {custom && !policy.device && selected.some(o => o.device) && <Notice text={tr("未开启本机资源，已选的本机操作不会生效。")} />}
        </div>}
        <div className="mcp-access-card">
          <label className="mcp-access-switch">
            <SquareTerminal size={17} aria-hidden />
            <span><strong>{tr("原始 SSH / SFTP")}</strong>
              <small>{tr("允许 AI 以登录账号执行命令、读写文件")}</small></span>
            <Switch aria-label={tr("原始 SSH 和 SFTP")} checked={policy.raw} onChange={raw => setPolicy({ ...policy, raw })} />
          </label>
          <Notice text={warning} />
        </div>
      </div>
    </Modal>
  </>;
}
