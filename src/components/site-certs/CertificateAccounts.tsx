import { localizeMessage, tr } from "../../i18n";
import { LoadingStatus, PanelLoading } from "../Loading";
import { useState } from "react";
import { App, Button, Empty, Form, Input, Popconfirm, Segmented, Select, Space, Tag, Typography } from "antd";
import { Copy, Globe, KeyRound, Pencil, Plus, ShieldCheck, Trash2 } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import type { CertificateAccount, ConnectionPayload } from "../../types";
import { publicCertAcmeCA, PUBLIC_CERT_ACME_CAS } from "../../utils/siteCerts";
import { ScopedModal as Modal } from "../../utils/tabScopedModal";
import { copyTextToClipboard } from "../../utils/clipboard";
import { dnsPermissionText, dnsProviders } from "./dnsProviders";
import styles from "./CertRequest.module.css";

type Kind = CertificateAccount["kind"];
type AccountInput = Partial<CertificateAccount> & {
  accessId?: string;
  secret?: string;
  eabKid?: string;
  eabHmac?: string;
};

type Props = {
  connection: ConnectionPayload;
  accounts: CertificateAccount[];
  initialKind: Kind;
  ca?: string;
  loading: boolean;
  error?: string;
  onRefresh: () => void;
  onChange: (accounts: CertificateAccount[]) => void;
  onSelect?: (account: CertificateAccount) => void;
  onClose: () => void;
};

export function CertificateAccounts({
  connection, accounts, initialKind, ca, loading, error, onRefresh, onChange, onSelect, onClose,
}: Props) {
  const { message } = App.useApp();
  const [kind, setKind] = useState(initialKind);
  const [editing, setEditing] = useState<CertificateAccount | "new" | null>(null);
  const [saving, setSaving] = useState(false);
  const [form] = Form.useForm<AccountInput>();
  const dns = kind === "dns";
  const list = accounts.filter((item) => item.kind === kind);
  const name = dns ? tr("DNS 账户") : tr("ACME 账户");
  const existing = editing && editing !== "new" ? editing : undefined;
  const Icon = dns ? Globe : KeyRound;

  async function change(action: "save" | "delete", account: AccountInput) {
    setSaving(true);
    try {
      const updated = await invoke<CertificateAccount[]>("site_certs_accounts", { connection, action, account });
      onChange(updated);
      setEditing(null);
      message.success(action === "delete" ? tr("账户已删除") : tr("账户已保存到当前服务器"));
    } catch (cause) {
      message.error(localizeMessage(String(cause)));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open width={680}
      title={editing ? (existing ? tr("编辑") + " " : tr("添加") + " ") + name : tr("证书账户管理")}
      className="site-certs-form-modal"
      onCancel={() => editing ? setEditing(null) : onClose()}
      mask={{ closable: !saving }}
      closable={!saving} keyboard={!saving}
      footer={editing ? undefined : null}
      onOk={() => form.submit()}
      okText={tr("保存账户")} cancelText={tr("返回")} confirmLoading={saving}
      cancelButtonProps={{ disabled: saving }}
    >
      {editing ? (
        <Form
          form={form} layout="vertical" disabled={saving} clearOnDestroy autoComplete="off"
          className="site-certs-website-form"
          initialValues={existing ?? { provider: dns ? "alidns" : ca || "letsencrypt" }}
          onFinish={(input: AccountInput) => void change("save", { ...input, id: existing?.id, kind })}
        >
          <AccountFields dns={dns} editing={!!existing} />
        </Form>
      ) : (
        <div className={styles.accountPanel}>
          <div className={styles.row}>
            <Segmented
              value={kind} onChange={(value) => setKind(value as Kind)} disabled={saving}
              options={[
                { value: "dns", label: tr("DNS 账户"), icon: <Globe size={14} /> },
                { value: "acme", label: tr("ACME 账户"), icon: <KeyRound size={14} /> },
              ]}
            />
            <Button type="primary" icon={<Plus size={15} />} onClick={() => setEditing("new")} disabled={saving || loading || !!error}>
              {tr("添加")} {name}
            </Button>
          </div>
          <Typography.Text type="secondary">
            {dns ? tr("用于自动添加和清理域名验证所需的 TXT 记录。") : tr("用于向颁发机构申请和续期证书。自定义机构可配置目录地址和 EAB。")}
          </Typography.Text>
          {saving && <LoadingStatus label={tr("正在保存账户")} />}
          <div aria-busy={loading || saving} inert={loading || saving}>
            {loading && !list.length ? <PanelLoading label={tr("正在读取账户")} layout="list" /> : error ? (
              <Space><Typography.Text type="danger">{error}</Typography.Text><Button onClick={onRefresh}>{tr("重试")}</Button></Space>
            ) : list.length ? (
              <div className={styles.accountList}>
                {list.map((item) => (
                  <div key={item.id} className={styles.account}>
                    <div className="site-certs-card-icon"><Icon size={18} /></div>
                    <div className={styles.accountInfo}>
                      <Typography.Text strong ellipsis={{ tooltip: true }}>{item.name}</Typography.Text>
                      <Typography.Text type="secondary" ellipsis={{ tooltip: true }}>
                        {dns ? item.zone || tr("自动识别托管区域") : item.email}
                      </Typography.Text>
                    </div>
                    <Tag>{dns ? dnsProviders[item.provider]?.label ?? item.provider : publicCertAcmeCA(item.provider).title}</Tag>
                    {onSelect && kind === initialKind && (dns || ca === item.provider) && (
                      <Button size="small" onClick={() => onSelect(item)}>{tr("选用")}</Button>
                    )}
                    <Button size="small" icon={<Pencil size={13} />} onClick={() => setEditing(item)}>{tr("编辑")}</Button>
                    <Popconfirm
                      title={tr("删除账户「{0}」？", item.name)}
                      description={tr("删除远端保存的账户和密钥，无法恢复。")}
                      okButtonProps={{ danger: true }} okText={tr("删除")} cancelText={tr("取消")}
                      onConfirm={() => change("delete", { id: item.id })}
                    >
                      <Button danger size="small" icon={<Trash2 size={13} aria-hidden />} aria-label={tr("删除账户 {0}", item.name)} />
                    </Popconfirm>
                  </div>
                ))}
              </div>
            ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={tr("当前服务器还没有 {0}", name)} />}
          </div>
          <div className={styles.hint}>
            <KeyRound size={15} />
            <span>{tr("账户保存在当前服务器，供签发和自动续期使用。密钥保存后不再显示。")}</span>
          </div>
        </div>
      )}
    </Modal>
  );
}

function DnsPermissions({ provider }: { provider: string }) {
  const { message } = App.useApp();
  const guide = dnsProviders[provider];
  if (!guide) return null;

  async function copy() {
    try {
      await copyTextToClipboard(dnsPermissionText(guide));
      message.success(tr("已复制权限清单"));
    } catch {
      message.error(tr("复制失败，请手动复制权限名称"));
    }
  }

  return (
    <section className={styles.permissions} aria-label={tr("所需权限")}>
      <div className={styles.row}>
        <div className={styles.deployLabel}>
          <ShieldCheck size={16} />{tr("所需权限")}
          <Typography.Text type="secondary">{guide.policy}</Typography.Text>
        </div>
        <Button type="link" size="small" icon={<Copy size={14} />} onClick={copy}>{tr("复制清单")}</Button>
      </div>
      <dl>
        {guide.permissions.map(({ scope, actions }) => (
          <div key={scope}>
            <dt>{scope}</dt>
            <dd>{actions.map((action) => <code key={action}>{action}</code>)}</dd>
          </div>
        ))}
      </dl>
      {guide.dependencies && (
        <details>
          <summary>{guide.dependencies.scope}</summary>
          <div>{guide.dependencies.actions.map((action) => <code key={action}>{action}</code>)}</div>
        </details>
      )}
      <span>{guide.note}</span>
    </section>
  );
}

function AccountFields({ dns, editing }: { dns: boolean; editing: boolean }) {
  const form = Form.useFormInstance();
  const provider = Form.useWatch("provider", form);
  const cloudflare = provider === "cloudflare";
  const regional = provider === "esa" || provider === "huaweicloud";
  const placeholder = editing ? tr("留空保留原值") : undefined;
  const credentials = provider === "tencentcloud" ? ["SecretId", "SecretKey"]
    : provider === "huaweicloud" ? [tr("访问密钥 ID (AK)"), tr("秘密访问密钥 (SK)")] : ["AccessKey ID", "AccessKey Secret"];
  return (
    <>
      <div className={styles.columns}>
        <Form.Item name="name" label={tr("账户名称")} rules={[{ required: true, whitespace: true, message: tr("请输入账户名称") }]}>
          <Input maxLength={40} placeholder={dns ? tr("生产域名") : tr("网站证书")} />
        </Form.Item>
        <Form.Item name="provider" label={dns ? tr("DNS 服务商") : tr("证书颁发机构")} rules={[{ required: true }]}>
          <Select
            disabled={editing}
            options={dns ? Object.entries(dnsProviders).map(([value, { label }]) => ({ value, label }))
              : PUBLIC_CERT_ACME_CAS.map(({ id, title }) => ({ value: id, label: title }))}
            onChange={(value) => {
              form.resetFields(["accessId", "secret", "region", "zone", "eabKid", "eabHmac", "directoryUrl"]);
              if (value === "esa") form.setFieldValue("region", "cn-hangzhou");
            }}
          />
        </Form.Item>
      </div>
      {dns ? (
        <>
          <DnsPermissions provider={provider} />
          <div className={cloudflare ? undefined : styles.columns}>
            {!cloudflare && (
              <Form.Item name="accessId" label={credentials[0]} rules={[{ required: !editing, whitespace: true, message: tr("请填写密钥 ID") }]}>
                <Input autoComplete="off" placeholder={placeholder} />
              </Form.Item>
            )}
            <Form.Item name="secret" label={cloudflare ? "API Token" : credentials[1]} rules={[{ required: !editing, whitespace: true, message: tr("请填写密钥") }]}>
              <Input.Password autoComplete="new-password" placeholder={placeholder} />
            </Form.Item>
          </div>
          {!cloudflare && (
            <div className={regional ? styles.columns : undefined}>
              <Form.Item name="zone" label={tr("托管根域名")} extra={tr("可选。仅当无法自动识别托管区域时填写。")}>
                <Input placeholder="example.com" />
              </Form.Item>
              {provider === "esa" && (
                <Form.Item name="region" label={tr("ESA 接入点")}>
                  <Select placeholder={tr("默认使用杭州")} options={[
                    { value: "cn-hangzhou", label: tr("杭州（cn-hangzhou）") },
                    { value: "ap-southeast-1", label: tr("新加坡（ap-southeast-1）") },
                  ]} />
                </Form.Item>
              )}
              {provider === "huaweicloud" && <Form.Item name="region" label={tr("区域 ID")}>
                <Input placeholder={tr("可选，如 cn-north-4")} />
              </Form.Item>}
            </div>
          )}
        </>
      ) : (
        <>
          <Form.Item name="email" label={tr("联系邮箱")} rules={[{ required: true, type: "email", message: tr("请输入有效邮箱") }]}>
            <Input disabled={editing} placeholder="admin@example.com" />
          </Form.Item>
          {provider === "custom" && (
            <Form.Item name="directoryUrl" label={tr("ACME 目录地址")} rules={[{ required: true, pattern: /^https:\/\//, message: tr("请输入 HTTPS 目录地址") }]}>
              <Input disabled={editing} placeholder="https://ca.example.com/acme/directory" />
            </Form.Item>
          )}
          <div className={styles.columns}>
            <Form.Item name="eabKid" label="EAB KID"><Input autoComplete="off" placeholder={placeholder} /></Form.Item>
            <Form.Item name="eabHmac" label="EAB HMAC"><Input.Password autoComplete="new-password" placeholder={placeholder} /></Form.Item>
          </div>
          <Typography.Text type="secondary">{tr("仅在颁发机构要求绑定外部账户时填写这两项。首次签发时注册 ACME 账户。")}</Typography.Text>
        </>
      )}
    </>
  );
}
