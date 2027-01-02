import { tr } from "../../i18n";
import { Tooltip } from "antd";
import type { SiteCertsCa, SiteCertsCertRemoteStatus } from "../../types";

export function localCaOptions(cas: SiteCertsCa[]) {
  return cas.map((ca) => ({
    value: ca.id,
    label: `${ca.commonName || tr("未命名 CA")} · ${ca.id.slice(0, 8)}`,
  }));
}

export function SiteCertMeta({
  label,
  value,
  wide = false,
}: {
  label: string;
  value: string;
  wide?: boolean;
}) {
  return (
    <div className={`site-certs-meta${wide ? " is-wide" : ""}`}>
      <span>{label}</span>
      <Tooltip title={value}><strong>{value}</strong></Tooltip>
    </div>
  );
}

export function SiteCertPath({ label, value }: { label: string; value: string }) {
  return (
    <div className="site-certs-path-item">
      <span>{label}</span>
      <Tooltip title={value}><code>{value}</code></Tooltip>
    </div>
  );
}

export function RemoteCertStatusBadge({
  status,
  checkCa = true,
}: {
  status?: SiteCertsCertRemoteStatus;
  checkCa?: boolean;
}) {
  if (!status) {
    return <small className="site-certs-cert-status is-unknown">{tr("未校验")}</small>;
  }
  if (status.ok) {
    return <small className="site-certs-cert-status is-ok">{tr("远端正常")}</small>;
  }
  const missing = (checkCa
    ? ["serverKey", "serverCert", "caCert"]
    : ["serverKey", "serverCert"])
    .filter((key) => !status.files[key]?.exists)
    .map((key) => {
      if (key === "serverKey") return "server.key";
      if (key === "serverCert") return "server.crt";
      return "ca.crt";
    });
  return (
    <small className="site-certs-cert-status is-missing">
      {tr("缺失")} {missing.join(", ") || tr("文件")}
    </small>
  );
}

export function formatFingerprint(value: string) {
  return (
    value
      .match(/.{1,2}/g)
      ?.slice(0, 12)
      .join(":") ?? value
  );
}
