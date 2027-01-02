import { useId, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { App, Button, Checkbox, Input, Switch, Tag, Typography } from "antd";
import { BadgeCheck, CircleOff, Info, ScanEye, Search, ShieldCheck, SlidersHorizontal, SquareTerminal, TriangleAlert, Wrench } from "lucide-react";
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
  full: { icon: ShieldCheck, label: () => tr("完整管理"), hint: () => tr("允许申请全部服务器管理操作") },
  custom: { icon: SlidersHorizontal, label: () => tr("自定义"), hint: () => tr("逐项选择允许的操作") },
};

function supportsAutoApproval(mode: AiPolicy["mode"]) {
  return mode === "full" || mode === "custom";
}

export function accessLabel(p = legacy) {
  const label = p.raw ? (p.mode === "off" ? "SSH / SFTP" : tr("管理 + SSH / SFTP")) : modes[p.mode].label();
  return p.autoApprove && supportsAutoApproval(p.mode) ? tr("{0} · 自动同意", label) : label;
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

type Operation = { name: string; label: string; target: "server" | "local"; requires: string[] };
async function loadOperations() {
  const { actions } = await invoke<{ actions: Operation[] }>("management_options");
  return actions.filter(action => action.target !== "local");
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
        {localizeMessage(o.label)}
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
  const canAutoApprove = supportsAutoApproval(policy.mode);
  const autoApprove = canAutoApprove && policy.autoApprove === true;
  const catalog = usePanelData(snapshot && custom ? snapshot.id : undefined, loadOperations);
  const options = catalog.data ?? [];
  const selected = options.filter(o => policy.actions.includes(o.name));
  const missing = [...new Set(selected.flatMap(o => o.requires).filter(name => !policy.actions.includes(name)))];
  // Keep removed actions visible for review, never silently drop a saved grant.
  const unknown = policy.actions.filter(name => !options.some(o => o.name === name));
  const invalid = custom && (!catalog.loaded || !policy.actions.length || !!missing.length || !!unknown.length);
  const old = snapshot?.management;
  const needsRenewal = old && (old.mode === "full" || old.mode === "custom") && !old.device && !old.serverResources;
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
      const grant = { ...policy, autoApprove, actions: custom ? policy.actions : [] };
      await invoke("set_ai_management", { id: snapshot.id, policy: grant, expected: snapshot });
      setSnapshot(undefined);
      await refresh();
      message.success(tr("服务器管理权限已保存"));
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
            <span>{snapshot?.group !== undefined ? tr("· 仅对本机生效，适用于分组当前和后续加入的服务器") : tr("· 单台服务器 · 仅对本机生效")}</span>
          </div>
        </div>
      </div>}
      onCancel={() => { if (!busy) setSnapshot(undefined); }} onOk={() => void save()} confirmLoading={busy}
      okText={tr("保存到本机")} cancelText={tr("取消")} okButtonProps={{ disabled: invalid }} cancelButtonProps={{ disabled: busy }}>
      <div className="mcp-access-fields" inert={busy}>
        <ModeList mode={policy.mode} onChange={mode => setPolicy({ ...policy, mode, autoApprove: false })} />
        {custom && <div className="mcp-access-card mcp-access-custom">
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
        <div className="mcp-access-card">
          <label className="mcp-access-switch mcp-access-auto">
            <BadgeCheck size={17} aria-hidden />
            <span><strong>{tr("自动同意管理请求")}</strong>
              <small>{canAutoApprove
                ? tr("仅限此 ID 已获授权的操作，无需逐次审批。")
                : tr("当前管理范围没有需要审批的操作。")}</small></span>
            <Switch aria-label={tr("自动同意管理请求")} disabled={!canAutoApprove} checked={autoApprove}
              onChange={checked => setPolicy({ ...policy, autoApprove: checked })} />
          </label>
          {autoApprove && <Notice text={snapshot?.group !== undefined
            ? tr("分组内当前和后续加入的服务器均会自动执行已授权的敏感操作，并记入操作记录。")
            : tr("已授权的敏感操作也会直接执行，并记入操作记录。")} />}
        </div>
        {canAutoApprove && <div className="mcp-access-hint">
          <Info size={16} aria-hidden />
          <span>{tr("需要选择本机资源、补充信息或输入确认内容时，仍需手动核对。此 ID 无权管理本机资源库。")}
            {needsRenewal && <div>{tr("旧授权未开放这些操作，重新保存后可按所选权限申请。")}</div>}
          </span>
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
