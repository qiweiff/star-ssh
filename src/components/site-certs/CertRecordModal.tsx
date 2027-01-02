import { getLocale, localizeMessage, tr } from "../../i18n";
import { Button, Checkbox, Form, InputNumber, Space, Switch, Typography } from "antd";
import { RefreshCw } from "lucide-react";
import { useState, type ComponentProps, type ReactNode } from "react";
import type { ConnectionPayload, SiteCertsCertRecord, SiteCertsCertRemoteStatus } from "../../types";
import { ScopedModal as Modal } from "../../utils/tabScopedModal";
import {
  canRenewCert,
  certRecordDomains,
  certRecordIssuer,
  certificateMethod,
  certVerificationLabel,
  formatRecordExpiry,
  managedCertIssuerId,
} from "../../utils/siteCerts";
import { CloudflareTokenField, PublicCertActions, PublicCertForm } from "./CertModals";
import { PanelTabs } from "../PanelTabs";
import { RemoteCertStatusBadge, SiteCertMeta, SiteCertPath } from "./shared";
import styles from "./CertRecordModal.module.css";

export type AutoRenewFormValues = {
  enabled: boolean;
  renewBeforeDays: number;
  httpPort?: number;
  cloudflareToken?: string;
};

type CertRecordModalProps = {
  mode: "manage" | "delete";
  record: SiteCertsCertRecord;
  status?: SiteCertsCertRemoteStatus;
  action: string | null;
  connection?: ConnectionPayload;
  renewalForm: ComponentProps<typeof PublicCertForm>;
  renewalActions: ComponentProps<typeof PublicCertActions>;
  onClose: () => void;
  onCheck: () => void;
  onDelete: (files: boolean) => void;
  onSaveAutoRenew: (values: AutoRenewFormValues) => Promise<boolean>;
  onFillCertForm: () => void;
  onReissue: () => void;
};

export function CertRecordModal({
  mode,
  record,
  status,
  action,
  connection,
  renewalForm,
  renewalActions,
  onClose,
  onCheck,
  onDelete,
  onSaveAutoRenew,
  onFillCertForm,
  onReissue,
}: CertRecordModalProps) {
  const kind = record.certType;
  const renewable = canRenewCert(record);
  const checking = action === `check-cert:${record.id}`;
  const deleting = action === `delete-cert:${record.id}`;
  const autoRenewSaving = action === `auto-renew:${record.id}`;
  const reissuing = action === `issue-cert:${record.id}`;
  const busy = deleting || autoRenewSaving || reissuing || renewalForm.saving;
  const [activeTab, setActiveTab] = useState(kind === "external" || kind === "cluster" ? "details" : "renew");
  const standaloneDelete = mode === "delete";
  const deleteContent = (
    <DeleteCertificate record={record} deleting={deleting} onDelete={onDelete} onCancel={standaloneDelete ? onClose : undefined} />
  );

  let renewContent: ReactNode;
  if (renewable) {
    renewContent = (
      <div className={styles.renewPanel}>
        <div>
          <PublicCertForm {...renewalForm} renewal />
        </div>
        <PublicCertActions {...renewalActions} renewal />
      </div>
    );
  } else if (kind === "selfSigned") {
    renewContent = (
      <Space wrap>
        <Button onClick={onFillCertForm} disabled={reissuing}>{tr("编辑签发参数")}</Button>
        <Button type="primary" onClick={onReissue} loading={reissuing}>{tr("重新签发")}</Button>
      </Space>
    );
  } else {
    renewContent = <Typography.Text type="secondary">{tr("请在管理该外部证书的服务中续期。")}</Typography.Text>;
  }

  return (
    <Modal
      open
      title={`${standaloneDelete ? tr("删除证书") : tr("证书管理")} · ${record.name}`}
      width={standaloneDelete ? 520 : 760}
      className="site-certs-form-modal"
      footer={null}
      closable={!busy}
      keyboard={!busy}
      mask={{ closable: !busy }}
      onCancel={onClose}
    >
      {standaloneDelete ? deleteContent : (
        <PanelTabs
          activeKey={activeTab}
          onChange={setActiveTab}
          items={[
            { key: "renew", label: tr("续期"), children: renewContent },
            {
              key: "details",
              label: tr("详情"),
              children: <CertDetails record={record} status={status} checking={checking} onCheck={onCheck} />,
            },
            {
              key: "autoRenew",
              label: tr("自动续期设置"),
              children: renewable && certificateMethod(record) !== "manual" ? (
                <AutoRenewForm
                  key={JSON.stringify([
                    managedCertIssuerId(record),
                    certificateMethod(record),
                    record.settings?.dnsAccountId,
                    record.autoRenewEnabled,
                    record.renewBeforeDays,
                    record.renewalHttpPort,
                  ])}
                  record={record}
                  connection={connection}
                  saving={autoRenewSaving}
                  onSave={onSaveAutoRenew}
                />
              ) : <Typography.Text type="secondary">{renewable ? tr("手动 DNS 需要在续期时重新添加 TXT 记录。如需自动续期，请切换到自动 DNS 或 HTTP 验证并重新签发。") : tr("此证书不支持自动续期。")}</Typography.Text>,
            },
            { key: "delete", label: tr("删除"), children: deleteContent },
          ].filter((tab) => kind !== "cluster" || tab.key === "details" || tab.key === "delete")
            .map((tab) => ({ ...tab, disabled: (busy || checking) && tab.key !== activeTab }))}
        />
      )}
    </Modal>
  );
}

function CertDetails({ record, status, checking, onCheck }: {
  record: SiteCertsCertRecord;
  status?: SiteCertsCertRemoteStatus;
  checking: boolean;
  onCheck: () => void;
}) {
  const kind = record.certType;
  return (
    <div className={styles.details}>
      <div className="site-certs-meta-grid">
        <SiteCertMeta label={tr("证书名称")} value={record.clusterSource || record.name} />
        <SiteCertMeta label={tr("域名")} value={certRecordDomains(record)} />
        <SiteCertMeta label={tr("证书颁发机构")} value={certRecordIssuer(record)} />
        <SiteCertMeta label={tr("验证方式")} value={certVerificationLabel(record)} />
        {record.settings && <SiteCertMeta label={tr("密钥算法")} value={record.settings.keyType} />}
        <SiteCertMeta label={tr("过期时间")} value={formatRecordExpiry(record, status)} />
        <SiteCertMeta label={tr("SSH 连接")} value={`${record.connectionUsername}@${record.connectionHost}:${record.connectionPort}`} />
        <SiteCertMeta label={tr("更新时间")} value={new Date(record.updatedAt * 1000).toLocaleString(getLocale())} />
        {canRenewCert(record) && (
          <>
            <SiteCertMeta label={tr("证书类型")} value={kind === "public" ? tr("公网证书") : tr("源站证书")} />
            <SiteCertMeta label={tr("自动续期")} value={record.autoRenewEnabled ? tr("提前 {0} 天", record.renewBeforeDays || 30) : tr("已关闭")} />
          </>
        )}
      </div>
      <Space size={8} wrap>
        <RemoteCertStatusBadge status={status} checkCa={kind === "public" || kind === "selfSigned"} />
        <Button
          size="small"
          aria-label={tr("校验")}
          aria-busy={checking || undefined}
          disabled={checking}
          loading={checking}
          icon={<RefreshCw size={14} aria-hidden="true" />}
          onClick={onCheck}
        >
          {tr("校验")}
        </Button>
        {record.deployError && <Typography.Text type="warning">{tr("部署异常")} {localizeMessage(record.deployError)}</Typography.Text>}
        {record.lastRenewError && <Typography.Text type="danger">{tr("续期失败")} {localizeMessage(record.lastRenewError)}</Typography.Text>}
      </Space>
      <div className="site-certs-path-list">
        <SiteCertPath label={tr("远端目录")} value={record.certDir} />
        <SiteCertPath label={tr("证书")} value={record.certPath} />
        <SiteCertPath label={tr("私钥")} value={record.keyPath} />
        {record.caCertPath && <SiteCertPath label={tr("CA 证书")} value={record.caCertPath} />}
      </div>
    </div>
  );
}

function DeleteCertificate({
  record,
  deleting,
  onDelete,
  onCancel,
}: {
  record: SiteCertsCertRecord;
  deleting: boolean;
  onDelete: (files: boolean) => void;
  onCancel?: () => void;
}) {
  const [deleteFiles, setDeleteFiles] = useState(false);
  return (
    <div className={styles.details}>
      <Typography.Text>{record.certType === "cluster" ? tr("请先在集群中停止向本机分发，否则下次同步会恢复副本。删除集群副本需要同时删除文件。") : tr("确定删除证书「{0}」？默认仅删除 StarSSH 中的证书记录，保留远端证书文件。", record.name)}</Typography.Text>
      <Checkbox checked={deleteFiles} disabled={deleting} onChange={(event) => setDeleteFiles(event.target.checked)}>
        {tr("是否删除证书文件")}
      </Checkbox>
      {deleteFiles && (
        <div className="site-certs-path-list">
          <Typography.Text type="warning">{tr("正在使用这些文件的网站可能会受影响。")}</Typography.Text>
          {record.certType === "external" ? (
            <>
              <SiteCertPath label={tr("证书")} value={record.certPath} />
              <SiteCertPath label={tr("私钥")} value={record.keyPath} />
            </>
          ) : <SiteCertPath label={tr("远端证书目录")} value={record.certDir} />}
        </div>
      )}
      <div className="site-certs-issue-footer">
        {onCancel && <Button onClick={onCancel} disabled={deleting}>{tr("取消")}</Button>}
        <Button danger type="primary" loading={deleting} disabled={record.certType === "cluster" && !deleteFiles} onClick={() => onDelete(deleteFiles)}>
          {deleteFiles ? tr("删除文件和记录") : tr("删除记录")}
        </Button>
      </div>
    </div>
  );
}

function AutoRenewForm({
  record,
  connection,
  saving,
  onSave,
}: {
  record: SiteCertsCertRecord;
  connection?: ConnectionPayload;
  saving: boolean;
  onSave: (values: AutoRenewFormValues) => Promise<boolean>;
}) {
  const [form] = Form.useForm<AutoRenewFormValues>();
  const enabled = Form.useWatch("enabled", form);
  const method = certificateMethod(record);
  return (
    <Form
      form={form}
      layout="vertical"
      className={styles.autoRenewForm}
      disabled={saving}
      initialValues={{
        enabled: record.autoRenewEnabled ?? true,
        renewBeforeDays: record.renewBeforeDays || 30,
        httpPort: record.renewalHttpPort || 80,
      }}
      onFinish={async (values) => {
        if (await onSave(values)) form.setFieldValue("cloudflareToken", undefined);
      }}
    >
      <Typography.Paragraph type="secondary" className="site-certs-note">
        {tr("设置保存在远端。开启后会注册定时任务，需要服务器上的 cron 正常运行。")}
      </Typography.Paragraph>
      <div className={styles.autoRenewFields}>
        <Form.Item name="enabled" label={tr("自动续期")} valuePropName="checked">
          <Switch checkedChildren={tr("已开启")} unCheckedChildren={tr("已关闭")} />
        </Form.Item>
        <Form.Item name="renewBeforeDays" label={tr("提前续期")} rules={[{ required: true, message: tr("请输入提前续期天数") }]}>
          <InputNumber min={1} max={89} addonAfter={tr("天")} />
        </Form.Item>
        {method === "http" && (
          <Form.Item
            name="httpPort"
            label={tr("HTTP 验证端口")}
            rules={[{ required: true, message: tr("请输入 HTTP 验证端口") }]}
            extra={tr("公网 80 的 ACME 验证请求需要转发到该端口。")}
          >
            <InputNumber min={1} max={65535} />
          </Form.Item>
        )}
      </div>
      {(method === "origin" || (method === "dns" && record.cloudflareDns)) && enabled && (
        <CloudflareTokenField
          connection={connection}
          getName={() => record.name}
          getToken={() => form.getFieldValue("cloudflareToken")}
          getDomains={() => record.hosts}
          method={method}
          hasSavedToken={Boolean(record.autoRenewEnabled)}
          detail={record.autoRenewEnabled
            ? tr("留空会保留现有 Token，填写可替换。")
            : tr("Token 将保存到远端供续期任务使用，关闭自动续期会移除。")}
        />
      )}
      <div className="site-certs-issue-footer">
        <Button type="primary" htmlType="submit" loading={saving}>{tr("保存设置")}</Button>
      </div>
    </Form>
  );
}
