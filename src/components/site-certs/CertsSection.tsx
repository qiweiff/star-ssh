import { Button, Space, Tag, Typography } from "antd";
import { KeyRound, ShieldCheck } from "lucide-react";
import { CertificateList, type CertificateListProps } from "./CertificateList";

type CertsSectionProps = CertificateListProps & {
  hasLocalCa: boolean;
  onManageAccounts: () => void;
  onOpenDirectPublicCert: () => void;
  onOpenSelfSignedCert: () => void;
  onOpenExternalCert: () => void;
};

export function CertsSection({
  hasLocalCa,
  onManageAccounts,
  onOpenDirectPublicCert,
  onOpenSelfSignedCert,
  onOpenExternalCert,
  ...listProps
}: CertsSectionProps) {
  const certCount = listProps.certRecords.length;

  return (
    <section className="site-certs-card">
      <div className="site-certs-card-header">
        <div className="site-certs-card-icon">
          <ShieldCheck size={18} />
        </div>
        <div>
          <Typography.Title level={5}>证书管理</Typography.Title>
          <Typography.Text type="secondary">
            申请公网证书或 Cloudflare 源站证书，也可签发自签证书或引用外部证书文件。
          </Typography.Text>
        </div>
        <Space className="site-certs-card-header-actions" wrap>
          <Button icon={<KeyRound size={14} />} onClick={onManageAccounts}>账户管理</Button>
          <Button type="primary" onClick={onOpenDirectPublicCert}>
            申请证书
          </Button>
          <Button
            disabled={!hasLocalCa}
            onClick={onOpenSelfSignedCert}
          >
            签发自签证书
          </Button>
          <Button onClick={onOpenExternalCert}>添加外部证书</Button>
          <Tag color={certCount ? "success" : "default"}>
            {certCount ? `${certCount} 张` : "暂无证书"}
          </Tag>
        </Space>
      </div>

      <CertificateList {...listProps} />
    </section>
  );
}
