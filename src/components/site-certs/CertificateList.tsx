import { Button, Select } from "antd";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import type { SiteCertsCertRecord, SiteCertsCertRemoteStatus } from "../../types";
import { certRecordDomains, certRecordIssuer, certRecordKind, formatRecordExpiry } from "../../utils/siteCerts";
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
  const visibleRecords = certRecords.filter((record) => filter === "all" || certRecordKind(record) === filter);
  const busy = Boolean(action);

  return (
    <SiteCertList
      title="证书列表"
      rowKey="id"
      dataSource={visibleRecords}
      emptyText="没有符合筛选条件的证书"
      toolbar={(
        <>
          <Select
            aria-label="筛选证书"
            size="small"
            value={filter}
            className="site-certs-kind-select"
            onChange={setFilter}
            options={[
              { value: "all", label: "全部证书" },
              { value: "public", label: "公网证书" },
              { value: "cloudflareOrigin", label: "Cloudflare 源站证书" },
              { value: "selfSigned", label: "自签证书" },
              { value: "external", label: "外部证书" },
            ]}
          />
          <Button size="small" icon={<RefreshCw size={14} />} onClick={onRefreshCerts}>
            刷新
          </Button>
        </>
      )}
      columns={[
        {
          title: "域名",
          key: "domains",
          render: (_, record) => <SiteCertListText>{certRecordDomains(record)}</SiteCertListText>,
        },
        {
          title: "签发方式",
          key: "issuer",
          render: (_, record) => certRecordIssuer(record),
        },
        {
          title: "过期时间",
          key: "expiry",
          render: (_, record) => formatRecordExpiry(record, certRemoteStatuses[record.id]),
        },
      ]}
      actionWidth={154}
      actions={(record) => (
        <>
          <Button size="small" disabled={busy} onClick={() => onManageCert(record)}>
            更多
          </Button>
          <Button size="small" danger disabled={busy} onClick={() => onDeleteRecord(record)}>
            删除
          </Button>
        </>
      )}
    />
  );
}
