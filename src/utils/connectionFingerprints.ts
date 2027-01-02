import { tr } from "../i18n";
export type FingerprintRecord = {
  id: string;
  name: string;
  endpoint: string;
  local: string | null;
  fingerprint: string | null;
  synced: boolean;
  conflict: boolean;
  eligible: boolean;
  unverified: boolean;
  unverifiedAlias: boolean;
};

export type FingerprintReport = { profile: string | null; rows: FingerprintRecord[] };

export function fingerprintState(row: FingerprintRecord) {
  if (row.local && row.fingerprint && row.local !== row.fingerprint) return "mismatch";
  if (row.unverified) return "pending";
  if (row.conflict) return "conflict";
  if (row.unverifiedAlias) return "pending";
  if (row.local) return "trusted";
  return row.fingerprint ? "pending" : "missing";
}

export function fingerprintStatus(row: FingerprintRecord) {
  switch (fingerprintState(row)) {
    case "mismatch": return tr("不一致");
    case "pending": return tr("待核对");
    case "conflict": return tr("有冲突");
    case "trusted": return tr("已信任");
    case "missing": return tr("未记录");
  }
}

export function needsReview(row: FingerprintRecord) {
  const state = fingerprintState(row);
  return state !== "trusted" && state !== "missing";
}

export function reviewableHosts(rows: FingerprintRecord[]) {
  // Several connections (and multiple group memberships) can share one trust decision.
  return [...new Map(rows.filter((row) => row.eligible).map((row) => [row.endpoint, row])).values()];
}

export function reviewHint(row: FingerprintRecord, signedIn: boolean) {
  if (row.unverified) return tr("指纹来自导入文件，请在连接时单独核对服务器身份。");
  if (row.local && row.fingerprint && row.local !== row.fingerprint)
    return tr("指纹不一致。请先向管理员核实服务器是否更换过主机密钥，再在连接时核对。本机记录不会被覆盖。");
  if (row.conflict) return tr("此地址有冲突的连接记录，请检查同一主机和端口的配置，并在连接时单独核对。");
  if (row.unverifiedAlias) return tr("同一主机和端口存在未经核对的导入记录，请在连接时单独核对。");
  if (row.local) return row.synced ? tr("本机信任的指纹与同步记录一致。") : tr("本机已信任此服务器。");
  if (!row.fingerprint) return tr("首次连接时，请核对服务器提供的指纹。");
  if (!signedIn) return tr("请在连接时核对指纹，或登录配置同步后再核对同步记录。");
  if (!row.eligible) return tr("此连接尚未完成同步。请等待同步完成，或在连接时单独核对。");
  return tr("请通过服务器控制台或管理员核实同步指纹。信任范围为本机上使用此主机和端口的连接。");
}
