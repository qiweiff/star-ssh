import { useState } from "react";
import { Alert, Button, Input, Space, Tooltip } from "antd";
import { Plus, X } from "lucide-react";
import { ScopedModal } from "../../../../utils/tabScopedModal";
import { tcpTarget, tcpTargetLabel, type Inbound, type TcpTarget } from "./model";
import { usesFinalRules } from "./warnings";
import styles from "./Xray.module.css";

export function TcpTargets({ row, version, locked, save }: {
  row: Inbound; version?: string; locked: boolean; save: (row: Inbound) => void;
}) {
  const [open, setOpen] = useState(false);
  const [ip, setIp] = useState("");
  const [port, setPort] = useState("22");
  const targets = row.tcpTargets ?? [];
  const target = /^\d+$/.test(port) && tcpTarget(ip, Number(port));
  const duplicate = target && targets.some(item => item.ip === target.ip && item.port === target.port);
  const blocked = row.exit === "block";
  const incompatible = targets.length > 0 && !row.legacyTargets && usesFinalRules(version);

  function update(next: TcpTarget[]) {
    if (locked) return;
    // Keep the spelling of any existing rules, including after a version switch.
    const legacy = targets.length ? row.legacyTargets : usesFinalRules(version);
    save({ ...row, tcpTargets: next, legacyTargets: legacy || undefined });
    setOpen(false);
  }

  return <div className={styles.targets}>
    <Space wrap>
      {targets.map(item => <Space size={2} key={tcpTargetLabel(item)}>
        <code>{tcpTargetLabel(item)}</code>
        <Tooltip title="移除放行目标">
          <Button type="text" size="small" danger disabled={locked} icon={<X size={14} />}
            aria-label={`移除 ${row.tag} 的放行目标 ${tcpTargetLabel(item)}`}
            onClick={() => update(targets.filter(t => t !== item))} />
        </Tooltip>
      </Space>)}
      {incompatible ? <span className={styles.hint}>当前版本不支持这些规则，请核对 JSON</span> :
        blocked ? <span className={styles.hint}>{targets.length ? "切回直连后恢复放行" : "阻断所有目标"}</span> :
        <Button size="small" type="link" icon={<Plus size={14} />} disabled={locked} aria-label={`为 ${row.tag} 放行目标`}
          onClick={() => { setIp(""); setPort("22"); setOpen(true); }}>放行目标</Button>}
    </Space>
    {open && !incompatible && <ScopedModal open title="放行 TCP 目标" okText="保存到草稿" cancelText="取消"
      okButtonProps={{ disabled: locked || blocked || !target || !!duplicate }}
      onCancel={() => setOpen(false)} onOk={() => { if (target && !duplicate && !blocked) update([...targets, target]); }}>
      <div className={styles.dialog}>
        <Alert type="warning" showIcon title={`「${row.tag}」的所有用户都将能通过此入站访问该目标。请仅放行可信服务。`} />
        <label>目标 IP<Input aria-label="目标 IP" value={ip} autoFocus autoComplete="off" placeholder="单个 IPv4 或 IPv6 地址"
          onChange={e => setIp(e.target.value)} /></label>
        <label>TCP 端口<Input aria-label="TCP 端口" value={port} inputMode="numeric" placeholder="1–65535"
          onChange={e => setPort(e.target.value)} /></label>
        {duplicate ? <Alert type="info" showIcon title="此目标已在放行列表中" /> :
          (ip.trim() && !target) ? <Alert type="error" showIcon title="请输入单个有效 IP 和 1–65535 之间的端口" /> :
          <span className={styles.hint}>只允许指定的 IP 和 TCP 端口。其他目标仍遵循 Xray 的默认策略。</span>}
      </div>
    </ScopedModal>}
  </div>;
}
