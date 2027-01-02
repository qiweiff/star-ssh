import { tr } from "../../i18n";
import { Alert, Button, Tooltip, Typography } from "antd";
import { Link, ShieldCheck, Unlink } from "lucide-react";
import type { ConnectionPayload } from "../../types";
import { ScopedModal } from "../../utils/tabScopedModal";
import { GrantBadge, KeyDetails, KeyFingerprint, MoreKeys } from "./KeyParts";
import type { AuthorizedKey, GrantRow, LocalKey } from "./keys";
import styles from "./Keys.module.css";

export type GrantAction =
  | { kind: "verify"; local: LocalKey }
  | { kind: "configure"; local: LocalKey }
  | { kind: "grant" | "repair" | "installed"; local: LocalKey }
  | { kind: "details"; row: GrantRow }
  | { kind: "revoke"; remote: AuthorizedKey };

function keyName(row: GrantRow) {
  return row.local?.name ?? (row.matches[0]?.comment || row.matches[0]?.algorithm);
}

export function grantAction(row: GrantRow): GrantAction {
  if (row.local && row.status === "missing") return { kind: "grant", local: row.local };
  return { kind: "details", row };
}

export function ServerGrants({ rows, disabled, incomplete, verified, onAction }: {
  rows: GrantRow[];
  disabled: boolean;
  incomplete: boolean;
  verified: ReadonlySet<string>;
  onAction: (action: GrantAction) => void;
}) {
  return (
    <ul className={styles.grants}>
      {rows.map((row) => {
        const { local, matches, status, fingerprint } = row;
        const name = keyName(row);
        const repair = status === "permissions" && matches.some((key) => key.permissionIssue?.repairable);
        return (
          <li key={local?.id ?? fingerprint} className={styles.grant}>
            <div className={styles.identity}>
              <Typography.Text ellipsis={{ tooltip: name }}>{name}</Typography.Text>
              {!local && !incomplete && (
                <Tooltip title={tr("本机密钥库中没有匹配的私钥")}><span className={styles.onlyRemote}>{tr("仅远端")}</span></Tooltip>
              )}
            </div>
            <KeyFingerprint value={fingerprint} />
            <div className={styles.status}><GrantBadge status={status} /></div>
            <div className={styles.actions}>
              {local && status === "missing" ? (
                <Button size="small" disabled={disabled} onClick={() => onAction(grantAction(row))}>{tr("授权")}</Button>
              ) : !local && matches.length === 1 && status === "granted" ? (
                <Button type="link" size="small" disabled={disabled} onClick={() => onAction({ kind: "revoke", remote: matches[0] })}>{tr("撤销授权")}</Button>
              ) : (
                <>
                  {local && (repair ? (
                    <Button size="small" disabled={disabled} onClick={() => onAction({ kind: "repair", local })}>{tr("修复权限")}</Button>
                  ) : verified.has(fingerprint) ? (
                    <Typography.Text type="success">{tr("已验证")}</Typography.Text>
                  ) : (
                    <Button type="link" size="small" disabled={disabled} onClick={() => onAction({ kind: "verify", local })}>{tr("验证登录")}</Button>
                  ))}
                  <MoreKeys name={name} disabled={disabled} onClick={() => onAction({ kind: "details", row })} />
                </>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export function GrantDetails({ row, connection, onAction, onClose }: {
  row: GrantRow;
  connection: ConnectionPayload;
  onAction: (action: GrantAction) => void;
  onClose: () => void;
}) {
  const { matches, local } = row;
  return (
    <ScopedModal open title={tr("公钥授权详情")} footer={null} onCancel={onClose}>
      <div className={styles.fields}>
        <KeyDetails connection={connection} name={keyName(row)} fingerprint={row.fingerprint} />
        {local && (
          <div className={styles.menu}>
            <Button type="text" icon={<ShieldCheck size={16} />} onClick={() => onAction({ kind: "verify", local })}>{tr("验证登录")}</Button>
            <Button type="text" icon={<Link size={16} />} onClick={() => onAction({ kind: "configure", local })}>{tr("用于此连接")}</Button>
          </div>
        )}
        {matches.map((key) => (
          <div className={styles.file} key={key.path}>
            <Typography.Text type="secondary">{key.path}</Typography.Text>
            {key.permissionIssue && <Alert type="warning" showIcon title={tr("路径的所有者或权限可能导致 SSH 拒绝此密钥")} description={key.permissionIssue.path} />}
            <Button type="text" danger icon={<Unlink size={16} />} onClick={() => onAction({ kind: "revoke", remote: key })}>{tr("撤销授权")}</Button>
          </div>
        ))}
      </div>
    </ScopedModal>
  );
}

export function GrantDialog({ action, local, connection, busy, error, onSubmit, onClose }: {
  local: LocalKey;
  action: "grant" | "repair" | "installed";
  connection: ConnectionPayload;
  busy: boolean;
  error?: string;
  onSubmit: () => void;
  onClose: () => void;
}) {
  const installed = action === "installed";
  const repair = action === "repair";
  return (
    <ScopedModal open
      title={installed ? tr("公钥已写入") : repair ? tr("修复公钥权限") : tr("确认授权公钥")}
      okText={installed ? tr("验证登录") : repair ? tr("确认修复") : tr("确认授权")}
      cancelText={installed ? tr("稍后验证") : tr("取消")} onCancel={onClose} onOk={onSubmit}
      confirmLoading={busy} cancelButtonProps={{ disabled: busy }} closable={!busy} keyboard={!busy} mask={{ closable: !busy }}
    >
      <div className={styles.fields}>
        {error && <Alert type="error" showIcon title={error} />}
        <KeyDetails connection={connection} name={local.name} fingerprint={local.fingerprint} />
        <Typography.Text type="secondary">
          {installed ? tr("可用这把密钥建立一次独立的 SSH 连接，验证是否能登录。") : repair
            ? tr("将收紧授权文件和必要的 .ssh 目录权限，保留已有公钥。")
            : tr("仅向此账号的授权文件写入公钥，私钥保留在本机。")}
        </Typography.Text>
      </div>
    </ScopedModal>
  );
}
