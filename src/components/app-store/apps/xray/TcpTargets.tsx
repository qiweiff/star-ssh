import { tr } from "../../../../i18n";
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
        <Tooltip title={tr("移除放行目标")}>
          <Button type="text" size="small" danger disabled={locked} icon={<X size={14} />}
            aria-label={tr("移除 {0} 的放行目标 {1}", row.tag, tcpTargetLabel(item))}
            onClick={() => update(targets.filter(t => t !== item))} />
        </Tooltip>
      </Space>)}
      {incompatible ? <span className={styles.hint}>{tr("当前版本不支持这些规则，请核对 JSON")}</span> :
        blocked ? <span className={styles.hint}>{targets.length ? tr("切回直连后恢复放行") : tr("阻断所有目标")}</span> :
        <Button size="small" type="link" icon={<Plus size={14} />} disabled={locked} aria-label={tr("为 {0} 放行目标", row.tag)}
          onClick={() => { setIp(""); setPort("22"); setOpen(true); }}>{tr("放行目标")}</Button>}
    </Space>
    {open && !incompatible && <ScopedModal open title={tr("放行 TCP 目标")} okText={tr("保存到草稿")} cancelText={tr("取消")}
      okButtonProps={{ disabled: locked || blocked || !target || !!duplicate }}
      onCancel={() => setOpen(false)} onOk={() => { if (target && !duplicate && !blocked) update([...targets, target]); }}>
      <div className={styles.dialog}>
        <Alert type="warning" showIcon title={tr("「{0}」的所有用户都将能通过此入站访问该目标。请仅放行可信服务。", row.tag)} />
        <label>{tr("目标 IP")}<Input aria-label={tr("目标 IP")} value={ip} autoFocus autoComplete="off" placeholder={tr("单个 IPv4 或 IPv6 地址")}
          onChange={e => setIp(e.target.value)} /></label>
        <label>{tr("TCP 端口")}<Input aria-label={tr("TCP 端口")} value={port} inputMode="numeric" placeholder="1–65535"
          onChange={e => setPort(e.target.value)} /></label>
        {duplicate ? <Alert type="info" showIcon title={tr("此目标已在放行列表中")} /> :
          (ip.trim() && !target) ? <Alert type="error" showIcon title={tr("请输入单个有效 IP 和 1–65535 之间的端口")} /> :
          <span className={styles.hint}>{tr("只允许指定的 IP 和 TCP 端口。其他目标仍遵循 Xray 的默认策略。")}</span>}
      </div>
    </ScopedModal>}
  </div>;
}
