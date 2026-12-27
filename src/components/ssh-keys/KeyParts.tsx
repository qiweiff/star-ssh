import { Alert, Button, Tag, Tooltip, Typography } from "antd";
import { Check, CircleDashed, Ellipsis, TriangleAlert } from "lucide-react";
import type { ConnectionPayload } from "../../types";
import { shortFingerprint, type GrantStatus } from "./keys";
import styles from "./Keys.module.css";

export function KeyFingerprint({ value }: { value: string }) {
  return (
    <Tooltip title={value}>
      <span className={styles.fingerprint} aria-label={value} tabIndex={0}>{shortFingerprint(value)}</span>
    </Tooltip>
  );
}

export function KeyDetails({ name, fingerprint, connection }: {
  name: string;
  fingerprint: string;
  connection?: ConnectionPayload;
}) {
  return (
    <dl className={styles.details}>
      {connection && <>
        {connection.name && <><dt>服务器</dt><dd>{connection.name}</dd></>}
        <dt>账号</dt><dd>{connection.username}@{connection.host}:{connection.port}</dd>
      </>}
      <dt>密钥名称</dt><dd>{name}</dd>
      <dt>公钥指纹</dt>
      <dd><Typography.Text className={styles.fullFingerprint} copyable={{ text: fingerprint }}>{fingerprint}</Typography.Text></dd>
    </dl>
  );
}

export function KeyWarning({ unreadable }: { unreadable?: number }) {
  if (!unreadable) return null;
  return <Alert showIcon type="warning" title={`有 ${unreadable} 条本地密钥记录无法读取或 ID 冲突，已跳过。原文件保留在本机。`} />;
}

export function MoreKeys({ name, disabled, onClick }: { name: string; disabled: boolean; onClick: () => void }) {
  return (
    <Tooltip title="更多操作">
      <Button type="text" size="small" icon={<Ellipsis size={16} />} aria-label={`${name}的更多操作`}
        disabled={disabled} onClick={onClick} />
    </Tooltip>
  );
}

export function GrantBadge({ status }: { status: GrantStatus }) {
  switch (status) {
    case "granted": return <Tag color="success" variant="filled" icon={<Check size={13} />}>已授权</Tag>;
    case "missing": return <Tag variant="filled" icon={<CircleDashed size={13} />}>未授权</Tag>;
    case "permissions": return <Tag color="warning" variant="filled" icon={<TriangleAlert size={13} />}>权限异常</Tag>;
    case "unknown": return <Tag color="warning" variant="filled">未知</Tag>;
  }
}
