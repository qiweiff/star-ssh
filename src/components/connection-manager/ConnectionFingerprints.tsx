import { SkeletonBar } from "../Loading";
import { Alert, App, Button, Checkbox, Tag, Typography } from "antd";
import { ChevronRight, CircleDashed, Cloud, Fingerprint, Info, Monitor, ShieldAlert, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ConfigSync } from "../../hooks/useConfigSync";
import { usePanelData } from "../../hooks/usePanelData";
import type { SavedConnection } from "../../types";
import {
  fingerprintStatus, needsReview, reviewHint, reviewableHosts,
  type FingerprintRecord, type FingerprintReport,
} from "../../utils/connectionFingerprints";
import { ScopedModal } from "../../utils/tabScopedModal";

const labels = {
  已信任: [ShieldCheck, "success"], 待核对: [Fingerprint, "warning"],
  不一致: [ShieldAlert, "error"], 有冲突: [ShieldAlert, "error"], 未记录: [CircleDashed, "default"],
} as const;

function FingerprintTag({ row }: { row: FingerprintRecord }) {
  const status = fingerprintStatus(row);
  const [Icon, color] = labels[status];
  return <Tag className="fingerprint-tag" color={color} variant="filled" icon={<Icon size={14} />}>{status}</Tag>;
}

export function useConnectionFingerprints(active: boolean, sync: ConfigSync, connections: SavedConnection[]) {
  const read = useCallback(() => sync.action<FingerprintReport>("hostKeys"), [sync.action]);
  const scope = useMemo(() => active && connections.length
    ? JSON.stringify([sync.status?.server, sync.status?.username, connections.map(({ id, host, port }) => [id, host, port])])
    : undefined, [active, sync.status?.server, sync.status?.username, connections]);
  const keys = usePanelData(scope, read, { refreshKey: `${sync.changeNumber}:${sync.status?.revision}` });
  const [selection, setSelection] = useState<FingerprintReport>();
  useEffect(() => setSelection(undefined), [scope]);
  const records = useMemo(() => {
    const rows = new Map(keys.data?.rows.map((r) => [r.id, r]));
    const byId = new Map<string, FingerprintRecord>();
    for (const c of connections) {
      const record = rows.get(c.id);
      if (record && record.endpoint === `[${c.host.toLowerCase()}]:${c.port}`) byId.set(c.id, record);
    }
    return byId;
  }, [keys.data, connections]);
  const pending = [...records.values()].filter(needsReview);
  const batch = reviewableHosts(pending);
  const open = (rows: FingerprintRecord[]) => {
    if (keys.data && rows.length) setSelection({ profile: keys.data.profile, rows });
  };
  const review = (connection: SavedConnection) => {
    const record = records.get(connection.id);
    if (!record && keys.loading) return <SkeletonBar width={68} />;
    if (!record || keys.error) {
      return <Button type="text" size="small" loading={keys.loading} onClick={() => void keys.refresh()}>
        重新读取
      </Button>;
    }
    return (
      <button type="button" className="fingerprint-button"
        aria-label={`核对 ${connection.name} 的服务器指纹，${fingerprintStatus(record)}`}
        onClick={() => open([record])}>
        <FingerprintTag row={record} /><ChevronRight size={14} />
      </button>
    );
  };
  const stale = selection && (selection.profile !== keys.data?.profile ||
    selection.rows.some((row) => JSON.stringify(row) !== JSON.stringify(records.get(row.id))));
  return {
    review, records, pendingCount: pending.length,
    batchCount: batch.length, reviewBatch: () => open(batch),
    error: keys.error, refresh: keys.refresh,
    dialog: active && selection && (
      <FingerprintDialog selection={selection} sync={sync} stale={!!stale || !!keys.error}
        loading={keys.loading} refresh={keys.refresh} close={() => setSelection(undefined)} />
    ),
  };
}

function FingerprintDialog({ selection, sync, stale, loading, refresh, close }: {
  selection: FingerprintReport; sync: ConfigSync; stale: boolean; loading: boolean;
  refresh: () => Promise<void>; close: () => void;
}) {
  const { message } = App.useApp();
  const [checked, setChecked] = useState(false);
  const [saving, setSaving] = useState(false);
  const batch = selection.rows.length > 1;
  const canTrust = selection.profile && sync.status && selection.rows.every((row) => row.eligible);
  const blocked = !canTrust || !checked || saving || stale || loading || sync.busy;
  async function trust() {
    if (blocked) return;
    setSaving(true);
    try {
      await sync.action("trustHostKeys", { profile: selection.profile, rows: selection.rows });
      close();
      message.success(batch ? `已在本机信任 ${selection.rows.length} 台服务器的指纹` : "已在本机信任该服务器指纹");
    } catch (cause) {
      setChecked(false);
      message.error(String(cause));
    } finally {
      await refresh();
      setSaving(false);
    }
  }
  return (
    <ScopedModal open title={batch ? "批量核对服务器指纹" : "核对服务器指纹"} width={520}
      onCancel={() => { if (!saving) close(); }} footer={null} closable={!saving}>
      <div className="fingerprint-dialog">
        {selection.rows.map((row) => (
          <section key={row.id}>
            <div className="fingerprint-heading">
              <div><strong>{row.name}</strong><div>{row.endpoint.replace(/^\[([^:]+)\]:/, "$1:")}</div></div>
              <FingerprintTag row={row} />
            </div>
            <div className="fingerprint-values">
              {!batch && (
                <div>
                  <strong><Monitor size={15} />本机保存的指纹</strong>
                  {row.local ? <Typography.Text copyable>{row.local}</Typography.Text> : "本机尚未记录此服务器的指纹"}
                </div>
              )}
              <div>
                <strong><Cloud size={15} />{row.unverified ? "导入的指纹" : row.synced ? "同步记录中的指纹" : "连接记录中的指纹"}</strong>
                {row.fingerprint ? <Typography.Text copyable>{row.fingerprint}</Typography.Text> : "暂无记录"}
              </div>
            </div>
          </section>
        ))}
        {stale ? <Alert type="warning" showIcon title="指纹记录已变化或无法读取，请关闭后重新核对。" /> : (
          <div className="fingerprint-hint"><Info size={15} />
            {batch ? "请逐一核实以上同步指纹。仅信任列出的主机和端口，冲突和导入记录已排除。" : reviewHint(selection.rows[0], !!sync.status)}
          </div>
        )}
        {canTrust && !stale && (
          <div className="fingerprint-confirm">
            <Checkbox checked={checked} disabled={saving} onChange={(e) => setChecked(e.target.checked)}>
              {batch ? "我已逐一核对，指纹一致" : "我已核对，指纹一致"}
            </Checkbox>
            <Button type="primary" icon={<ShieldCheck size={16} />} disabled={blocked} loading={saving} onClick={() => void trust()}>
              {batch ? `在本机信任（${selection.rows.length}）` : "在本机信任"}
            </Button>
          </div>
        )}
      </div>
    </ScopedModal>
  );
}
