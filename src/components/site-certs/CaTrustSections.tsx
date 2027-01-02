import { tr } from "../../i18n";
import { Button, Select, Space, Tag, Typography } from "antd";
import { Download, RefreshCw, ShieldCheck, Upload } from "lucide-react";
import type {
  SiteCertsCa,
  SiteCertsTrustResult,
} from "../../types";
import {
  formatFingerprint,
  localCaOptions,
  SiteCertMeta,
} from "./shared";
import type { PanelDataStatus } from "../../hooks/usePanelData";
import { PanelDataError } from "../PanelData";

type CaSectionProps = {
  cas: SiteCertsCa[];
  selectedCa?: SiteCertsCa;
  onSelectCa: (id: string) => void;
  action: string | null;
  onGenerateCa: () => void;
  onRefresh: () => void;
  onExportCa: () => void;
  onImportCa: () => void;
};

export function CaSection({
  cas,
  selectedCa,
  onSelectCa,
  action,
  onGenerateCa,
  onRefresh,
  onExportCa,
  onImportCa,
}: CaSectionProps) {
  return (
    <section className="site-certs-card">
      <div className="site-certs-card-header site-certs-ca-summary">
        <Typography.Text type="secondary">
          {tr("证书与私钥会随加密的配置快照同步。")}
        </Typography.Text>
        <Tag color={cas.length ? "success" : "default"}>
          {cas.length ? tr("{0} 个 CA", cas.length) : tr("暂无 CA")}
        </Tag>
      </div>

      {selectedCa && (
        <>
          <CaSelect cas={cas} selectedCa={selectedCa} onSelectCa={onSelectCa} />
          <div className="site-certs-meta-grid">
            <SiteCertMeta label="SHA-256" value={formatFingerprint(selectedCa.fingerprintSha256)} wide />
          </div>
        </>
      )}

      <Space wrap>
        <Button
          type="primary"
          icon={<ShieldCheck size={15} />}
          loading={action === "generate-ca"}
          disabled={action === "import-ca"}
          onClick={onGenerateCa}
        >
          {tr("生成 CA")}
        </Button>
        <Button icon={<RefreshCw size={14} />} onClick={onRefresh}>
          {tr("刷新")}
        </Button>
        <Button
          icon={<Download size={14} />}
          disabled={!selectedCa}
          onClick={onExportCa}
        >
          {tr("导出证书")}
        </Button>
        <Button icon={<Upload size={14} />} loading={action === "import-ca"} disabled={action === "generate-ca"} onClick={onImportCa}>
          {tr("导入 CA")}
        </Button>
      </Space>
    </section>
  );
}

function CaSelect({ cas, selectedCa, onSelectCa }: Pick<CaSectionProps, "cas" | "selectedCa" | "onSelectCa">) {
  return (
    <Select
      aria-label={tr("本地 CA")}
      value={selectedCa?.id}
      options={localCaOptions(cas)}
      onChange={onSelectCa}
      className="site-certs-ca-select"
    />
  );
}

type TrustSectionProps = {
  action: string | null;
  cas: SiteCertsCa[];
  selectedCa: SiteCertsCa;
  onSelectCa: (id: string) => void;
  trust: PanelDataStatus<SiteCertsTrustResult>;
  onCheckTrust: () => void;
  onInstallTrust: () => void;
};

export function TrustSection({
  cas,
  selectedCa,
  onSelectCa,
  trust,
  action,
  onCheckTrust,
  onInstallTrust,
}: TrustSectionProps) {
  const trustStatus = trust.data;
  return (
    <section className="site-certs-card">
      <div className="site-certs-card-header site-certs-ca-summary">
        <Typography.Text type="secondary">
          {tr("将本地 CA 证书安装到远端系统信任区，方便远端服务验证同一 CA 签发的证书。")}
        </Typography.Text>
        <Tag color={trustStatus?.trusted ? "success" : "default"}>
          {trustStatus?.trusted ? tr("已信任") : tr("未确认")}
        </Tag>
      </div>
      <CaSelect cas={cas} selectedCa={selectedCa} onSelectCa={onSelectCa} />
      {trust.error && (
        <PanelDataError error={trust.error} loaded={trust.loaded} onRetry={() => void trust.refresh()} />
      )}

      <div className="site-certs-meta-grid">
        <SiteCertMeta
          label={tr("信任状态")}
          value={
            trustStatus
              ? trustStatus.trusted
                ? tr("远端已安装当前 CA")
                : tr("远端未安装当前 CA")
              : tr("尚未检查")
          }
        />
        <SiteCertMeta label={tr("系统")} value={trustStatus?.osId || "-"} />
        <SiteCertMeta
          label={tr("证书路径")}
          value={trustStatus?.certPath || "-"}
          wide
        />
        <SiteCertMeta
          label={tr("刷新命令")}
          value={trustStatus?.refreshCommand || "-"}
          wide
        />
        <SiteCertMeta
          label={tr("远端 SHA-256")}
          value={
            trustStatus?.installedFingerprint
              ? formatFingerprint(trustStatus.installedFingerprint)
              : "-"
          }
          wide
        />
        <SiteCertMeta
          label={tr("本地 SHA-256")}
          value={
            formatFingerprint(selectedCa.fingerprintSha256)
          }
          wide
        />
      </div>
      <Typography.Paragraph type="secondary" className="site-certs-note">
        {tr("安装会写入远端系统 CA 目录并执行刷新命令；当前 SSH 用户需要具备对应权限。")}
      </Typography.Paragraph>
      <Space wrap>
        <Button
          icon={<RefreshCw size={14} />}
          loading={trust.loading || action === "check-trust"}
          disabled={action === "install-trust"}
          onClick={onCheckTrust}
        >
          {tr("检查信任")}
        </Button>
        <Button
          type="primary"
          icon={<Upload size={14} />}
          loading={action === "install-trust"}
          disabled={action === "check-trust"}
          onClick={onInstallTrust}
        >
          {tr("安装到远端")}
        </Button>
      </Space>
    </section>
  );
}
