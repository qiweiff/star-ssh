import { localizeMessage, tr } from "../../i18n";
import { Button, Select, Tag, Tooltip } from "antd";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import type { SiteCertsCertRecord, SiteCertsCertRemoteStatus } from "../../types";
import { certRecordDomains, certRecordIssuer, certVerificationLabel, formatRecordExpiry } from "../../utils/siteCerts";
import type { CertFilter } from "./types";
import { SiteCertList, SiteCertListText } from "./SiteCertList";

export type CertificateListProps = {
  action: string | null;
  certRecords: SiteCertsCertRecord[];
  certRemoteStatuses: Record<string, SiteCertsCertRemoteStatus>;
  onRefreshCerts: () => void;
  onManageCert: (record: SiteCertsCertRecord) => void;
  onDeleteRecord: (record: SiteCertsCertRecord) => void;
};

export function CertificateList({
  certRecords,
  certRemoteStatuses,
  action,
  onRefreshCerts,
  onManageCert,
  onDeleteRecord,
}: CertificateListProps) {
  const [filter, setFilter] = useState<CertFilter>("all");
  const visibleRecords = certRecords.filter((record) => filter === "all" || record.certType === filter);
  const busy = Boolean(action);

  return (
    <SiteCertList
      title={tr("证书列表")}
      rowKey="id"
      dataSource={visibleRecords}
      emptyText={tr("没有符合筛选条件的证书")}
      toolbar={(
        <>
          <Select
            aria-label={tr("筛选证书")}
            size="small"
            value={filter}
            className="site-certs-kind-select"
            onChange={setFilter}
            options={[
              { value: "all", label: tr("全部证书") },
              { value: "cluster", label: tr("集群证书") },
              { value: "public", label: tr("公网证书") },
              { value: "cloudflareOrigin", label: tr("Cloudflare 源站证书") },
              { value: "selfSigned", label: tr("自签证书") },
              { value: "external", label: tr("外部证书") },
            ]}
          />
          <Button size="small" icon={<RefreshCw size={14} />} onClick={onRefreshCerts}>
            {tr("刷新")}
          </Button>
        </>
      )}
      columns={[
        {
          title: tr("域名"),
          key: "domains",
          render: (_, record) => <SiteCertListText>{certRecordDomains(record)}</SiteCertListText>,
        },
        {
          title: tr("证书颁发机构"),
          key: "issuer",
          render: (_, record) => certRecordIssuer(record),
        },
        {
          title: tr("验证方式"),
          key: "method",
          render: (_, record) => certVerificationLabel(record),
        },
        {
          title: tr("过期时间"),
          key: "expiry",
          render: (_, record) => (
            <>
              {formatRecordExpiry(record, certRemoteStatuses[record.id])}
              {record.lastRenewError && <Tooltip title={localizeMessage(record.lastRenewError)}><Tag color="warning">{tr("续期异常")}</Tag></Tooltip>}
              {record.deployError && <Tooltip title={localizeMessage(record.deployError)}><Tag color="warning">{tr("部署异常")}</Tag></Tooltip>}
            </>
          ),
        },
      ]}
      actionWidth={154}
      actions={(record) => (
        <>
          <Button size="small" disabled={busy} onClick={() => onManageCert(record)}>
            {tr("更多")}
          </Button>
          <Button size="small" danger disabled={busy} onClick={() => onDeleteRecord(record)}>
            {tr("删除")}
          </Button>
        </>
      )}
    />
  );
}
