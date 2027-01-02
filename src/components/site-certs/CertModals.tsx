import { localizeMessage, tr, trNode } from "../../i18n";
import { LoadingIcon } from "../Loading";
import { App, Button, Collapse, Form, Input, InputNumber, Segmented, Select, Space, Switch, Tag, Typography } from "antd";
import type { FormInstance } from "antd";
import { invoke } from "@tauri-apps/api/core";
import { ScopedModal as Modal } from "../../utils/tabScopedModal";
import { Check, Circle, FolderOutput, Globe, Info, KeyRound, ListChecks, X } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useEffect, useId, useRef, useState } from "react";
import styles from "./CertRequest.module.css";
import { certDomains, publicCertDefaults } from "./certRequest";
import { dnsProviders } from "./dnsProviders";
import type { CertificateAccount, ConnectionPayload, ManualDnsChallenge, SiteCertsCa, SiteCertsCertRecord, SiteCertsIssueStep, SiteCertsWebsiteRecord } from "../../types";
import { localCaOptions } from "./shared";
import {
  CLOUDFLARE_ORIGIN_CA,
  certIssueStepText,
  defaultNameFromHost,
  managedCertIssuer,
  MANAGED_CERT_ISSUERS,
  sanitizeCertName,
  type CloudflareCertMethod,
} from "../../utils/siteCerts";
import { RemotePathInput } from "../RemotePathInput";
import type {
  ExternalCertFormValues,
  PublicCertFormValues,
  SelfSignedCertFormValues,
} from "./types";
const CERT_PATH_ACCEPT = [".pem", ".crt", ".cer", ".key"];
const CLOUDFLARE_TOKEN_URL = "https://dash.cloudflare.com/profile/api-tokens";

function CloudflareTokenHelp({ method, detail }: { method: CloudflareCertMethod; detail: string }) {
  return (
    <>
      {tr("在 Cloudflare 创建 API Token。")} {method === "dns" ? (
        trNode("可用 Edit Zone DNS 模板，确认有 {0}，再添加 {1}。Zone Resources 仅包含 DNS 验证记录所在的域名区域。",
          <strong>Zone → DNS → Edit</strong>, <strong>Zone → Zone → Read</strong>)
      ) : (
        trNode("权限选择 {0}。Zone Resources 仅包含要签发的域名区域。", <strong>Zone → SSL and Certificates → Edit</strong>)
      )}
      {" "}{tr("无需填写 Zone ID。")} {detail}{" "}
      <Typography.Link
        href={CLOUDFLARE_TOKEN_URL}
        onClick={(event) => {
          event.preventDefault();
          void openUrl(CLOUDFLARE_TOKEN_URL);
        }}
      >
        {tr("创建 API Token")}
      </Typography.Link>
    </>
  );
}

export function CloudflareTokenField({
  connection,
  getName,
  getToken,
  getDomains,
  method,
  hasSavedToken,
  detail,
}: {
  connection?: ConnectionPayload;
  getName: () => string | undefined;
  getToken: () => string | undefined;
  getDomains: () => string[];
  method: CloudflareCertMethod;
  hasSavedToken: boolean;
  detail: string;
}) {
  const { message } = App.useApp();
  const inputId = useId();
  const [checking, setChecking] = useState(false);

  async function verifyToken() {
    if (!connection) return;
    const name = getName()?.trim();
    const cloudflareToken = getToken()?.trim() || undefined;
    if (!cloudflareToken && !name) {
      message.warning(tr("请输入 Cloudflare API Token 或填写保存过 Token 的证书名称"));
      return;
    }
    const domains = method === "dns" ? getDomains() : undefined;
    if (domains?.length === 0) {
      message.warning(tr("请先填写要校验的域名"));
      return;
    }
    setChecking(true);
    try {
      await invoke("site_certs_cloudflare_token_verify", {
        connection,
        name: name ? sanitizeCertName(name) : "",
        method,
        domains,
        cloudflareToken,
      });
      const source = cloudflareToken ? tr("输入的") : tr("远端保存的");
      message.success(method === "dns"
        ? tr("{0} Token 可读取目标 Cloudflare 区域和 DNS 记录", source)
        : tr("{0} Cloudflare API Token 有效", source));
    } catch (error) {
      message.error(localizeMessage(String(error)));
    } finally {
      setChecking(false);
    }
  }

  return (
    <Form.Item
      label="Cloudflare API Token"
      htmlFor={inputId}
      extra={<CloudflareTokenHelp method={method} detail={method === "dns"
        ? tr("{0} 检验会读取目标区域和 DNS 记录。签发时还需要写入 TXT 记录的权限。", detail)
        : detail} />}
    >
      <div className="site-certs-token-field">
        <Form.Item
          name="cloudflareToken"
          noStyle
          preserve={false}
          rules={[{ required: !hasSavedToken, whitespace: true, message: tr("请输入 Cloudflare API Token") }]}
        >
          <Input.Password id={inputId} autoComplete="off" maxLength={1024} />
        </Form.Item>
        <Button onClick={() => void verifyToken()} loading={checking} disabled={!connection || undefined}>
          {tr("检验 Token")}
        </Button>
      </div>
    </Form.Item>
  );
}

type ExternalCertModalProps = {
  open: boolean;
  form: FormInstance<ExternalCertFormValues>;
  connection?: ConnectionPayload;
  saving: boolean;
  onSave: () => void;
  onCancel: () => void;
};

export function ExternalCertModal({
  open,
  form,
  connection,
  saving,
  onSave,
  onCancel,
}: ExternalCertModalProps) {
  return (
    <Modal
      title={tr("添加外部证书")}
      open={open}
      width={760}
      className="site-certs-form-modal"
      okText={tr("添加证书")}
      cancelText={tr("取消")}
      confirmLoading={saving}
      onOk={onSave}
      onCancel={onCancel}
      afterClose={() => form.resetFields()}
      destroyOnHidden
    >
      <Form form={form} layout="vertical">
        <Form.Item
          name="name"
          label={tr("证书名称")}
          rules={[{ required: true, message: tr("请输入证书名称") }]}
          extra={tr("用于在证书列表和创建网站时识别该证书。")}
        >
          <Input placeholder="example.com" />
        </Form.Item>
        <Form.Item
          name="certPath"
          label={tr("证书文件路径")}
          rules={[
            { required: true, message: tr("请输入证书文件路径") },
            { pattern: /^\//, message: tr("请输入远端服务器上的绝对路径") },
          ]}
          extra={tr("远端服务器上的证书或完整证书链文件。当前 SSH 用户需要能读取该文件。")}
        >
          <RemotePathInput
            connection={connection}
            mode="file"
            accept={CERT_PATH_ACCEPT}
            placeholder="/etc/letsencrypt/live/example.com/fullchain.pem"
          />
        </Form.Item>
        <Form.Item
          name="keyPath"
          label={tr("私钥文件路径")}
          rules={[
            { required: true, message: tr("请输入私钥文件路径") },
            { pattern: /^\//, message: tr("请输入远端服务器上的绝对路径") },
          ]}
          extra={tr("远端服务器上的私钥文件。程序只引用该路径，不复制或续期；当前 SSH 用户需要能读取该文件。")}
        >
          <RemotePathInput
            connection={connection}
            mode="file"
            accept={CERT_PATH_ACCEPT}
            placeholder="/etc/letsencrypt/live/example.com/privkey.pem"
          />
        </Form.Item>
      </Form>
    </Modal>
  );
}

type PublicCertActionsProps = {
  form: FormInstance<PublicCertFormValues>;
  manual: ManualDnsChallenge | null;
  saving: boolean;
  cancelling?: boolean;
  onSave: () => void;
  onCancel: () => void;
  onBack: () => void;
  renewal?: boolean;
};

type PublicCertFormProps = Pick<PublicCertActionsProps, "form" | "saving" | "manual" | "renewal"> & {
  connection?: ConnectionPayload;
  steps?: SiteCertsIssueStep[];
  error?: string | null;
  certRecords: SiteCertsCertRecord[];
  accounts: CertificateAccount[];
  websites: SiteCertsWebsiteRecord[];
  onManageAccounts: (kind: CertificateAccount["kind"]) => void;
};

type PublicCertModalProps = PublicCertFormProps & PublicCertActionsProps & {
  open: boolean;
  afterClose: () => void;
};

export function PublicCertModal(props: PublicCertModalProps) {
  return (
    <Modal
      title={tr("申请证书")}
      open={props.open}
      width={760}
      className="site-certs-form-modal"
      mask={{ closable: !props.saving }}
      onCancel={props.onCancel}
      afterClose={props.afterClose}
      footer={<PublicCertActions {...props} />}
      destroyOnHidden
    >
      <PublicCertForm {...props} />
    </Modal>
  );
}

export function PublicCertActions({ form, manual, onBack, saving, cancelling, onSave, onCancel, renewal }: PublicCertActionsProps) {
  const method = Form.useWatch("method", form);
  const ca = Form.useWatch("ca", form);
  const label = manual ? tr("验证并签发") : method === "manual" && ca !== CLOUDFLARE_ORIGIN_CA
    ? tr("获取 TXT 记录") : renewal ? tr("续期") : tr("申请证书");
  return (
    <div className="site-certs-issue-footer">
      {manual && !saving && <Button onClick={onBack}>{tr("返回修改")}</Button>}
      {(!renewal || saving) && (
        <Button onClick={onCancel} disabled={cancelling}>
          {saving ? (renewal ? tr("取消续期") : tr("取消申请")) : tr("取消")}
        </Button>
      )}
      <Button type="primary" onClick={onSave} loading={saving} disabled={saving}>
        {saving ? tr("正在处理") : label}
      </Button>
    </div>
  );
}

function ManualDnsRecords({ manual }: { manual: ManualDnsChallenge }) {
  const entries = new Map<string, string[]>();
  for (const { name, value } of manual.records) {
    entries.set(name, [...(entries.get(name) ?? []), value]);
  }
  return (
    <div className={styles.accountPanel}>
      <div className={styles.manualTitle}><Globe size={20} />{tr("添加 TXT 记录")}</div>
      <Typography.Text type="secondary">
        {tr("若 DNS 控制台自动补全域名，主机记录只需填写前缀。")}<br />
        {trNode("例如，右侧已显示 {0} 时，{1} 只填 {2}。",
          <code>.example.com</code>, <code>_acme-challenge.www.example.com</code>, <code>_acme-challenge.www</code>)}
      </Typography.Text>
      {Array.from(entries, ([name, values]) => (
        <div className={styles.records} key={name}>
          <div className={styles.row}>
            <Typography.Text strong>{tr("主机记录")}</Typography.Text>
            <Tag color="processing">TXT</Tag>
          </div>
          <Typography.Text copyable className={styles.code}>{name}</Typography.Text>
          {values.map((value, index) => (
            <div key={value} className={styles.recordValue}>
              <Typography.Text type="secondary">{tr("记录值")}{values.length > 1 && ` ${index + 1}`}</Typography.Text>
              <Typography.Text copyable className={styles.code}>{value}</Typography.Text>
            </div>
          ))}
          {values.length > 1 && <Typography.Text type="warning">{tr("这些记录同名，请同时保留所有记录值。")}</Typography.Text>}
        </div>
      ))}
      <div className={styles.hint}>
        <Info size={15} />{tr("等待 DNS 生效后点击「验证并签发」。签发成功后可删除本次添加的 TXT 记录。")}
      </div>
    </div>
  );
}

function DeploymentFields() {
  const form = Form.useFormInstance<PublicCertFormValues>();
  const directories = Form.useWatch("directories", form);
  const script = Form.useWatch("script", form);
  const count = directories?.split(/\r?\n/).filter((line) => line.trim()).length ?? 0;
  const summary = [count > 0 && tr("{0} 个目录", count), script?.trim() && tr("运行脚本")].filter(Boolean).join(" · ");
  return (
    <Collapse
      className={styles.deployment}
      expandIconPlacement="end"
      items={[{
        key: "deploy", forceRender: true,
        label: <span className={styles.deployLabel}><FolderOutput size={15} />{tr("签发后部署")}</span>,
        extra: <Typography.Text type="secondary">{summary || tr("可选")}</Typography.Text>,
        children: (
          <div className={styles.accountPanel}>
            <Form.Item name="directories" label={tr("推送到服务器目录")} extra={tr("每行一个已存在的绝对路径。每次签发或续期后，覆盖目录内的 fullchain.pem 和 privkey.pem。")}>
              <Input.TextArea className={styles.code} autoSize={{ minRows: 2, maxRows: 5 }} placeholder="/etc/nginx/ssl/example.com" />
            </Form.Item>
            <Form.Item name="script" label={tr("部署后执行脚本")} extra={tr("证书保存且所有推送成功后，在服务器上用 /bin/sh -eu 执行，限时 60 秒。可用 $STARSSH_CERT_PATH 和 $STARSSH_KEY_PATH 引用证书与私钥。请勿填写密钥。")}>
              <Input.TextArea className={styles.code} autoSize={{ minRows: 2, maxRows: 8 }} placeholder={tr("例如 systemctl reload nginx")} />
            </Form.Item>
          </div>
        ),
      }]}
    />
  );
}

export function PublicCertForm({
  form, connection, saving, steps = [], error, certRecords, renewal, manual, accounts, websites, onManageAccounts,
}: PublicCertFormProps) {
  const formId = useId();
  const nameEditedRef = useRef(false);
  const runningStep = steps.find((step) => step.status === "running");
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const selectedCA = managedCertIssuer(Form.useWatch("ca", form));
  const origin = selectedCA.id === CLOUDFLARE_ORIGIN_CA;
  const validation = Form.useWatch("method", form) ?? "http";
  const method = origin ? "origin" : validation;
  const autoRenew = Form.useWatch("autoRenewEnabled", form);
  const currentName = Form.useWatch("name", form);
  const dnsId = Form.useWatch("dnsAccountId", form);
  const dns = accounts.filter((a) => a.kind === "dns");
  const acme = accounts.filter((a) => a.kind === "acme" && a.provider === selectedCA.id);
  const hasSavedToken = !!currentName && certRecords.some((record) =>
    record.autoRenewEnabled && record.name === sanitizeCertName(currentName)
      && (origin ? record.certType === "cloudflareOrigin" : record.cloudflareDns),
  );
  function selectWebsite(name: string) {
    const website = websites.find((w) => w.name === name);
    if (!website) return;
    const domains = website.domains.join(", ");
    form.setFieldValue("domains", domains);
    if (!renewal) syncCertNameFromHost(form, domains, nameEditedRef.current);
  }
  function manage(kind: CertificateAccount["kind"]) {
    return <Button type="link" size="small" onClick={(event) => { event.preventDefault(); onManageAccounts(kind); }}>{tr("管理账户")}</Button>;
  }
  useEffect(() => {
    if (!saving || !runningStep) {
      setElapsedSeconds(0);
      return;
    }
    setElapsedSeconds(0);
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [saving, runningStep?.step]);
  const issuing = saving || steps.some((step) => step.status !== "pending");

  return (
    <>
      {manual && <ManualDnsRecords manual={manual} />}
      <Form
        form={form}
        name={formId}
        className={`site-certs-website-form ${styles.form}`}
        style={manual ? { display: "none" } : undefined}
        layout="vertical"
        disabled={saving}
        initialValues={publicCertDefaults(connection?.host ?? "")}
        onValuesChange={(changed, values) => {
          if ("name" in changed) nameEditedRef.current = true;
          if (!renewal && "domains" in changed) {
            syncCertNameFromHost(form, certDomains(values.domains)[0], nameEditedRef.current);
          }
          if ("ca" in changed) {
            form.setFieldsValue({
              acmeAccountId: values.ca === "custom" ? undefined : "",
              cloudflareToken: "",
              ...(values.ca === CLOUDFLARE_ORIGIN_CA && { keyType: "EC256" }),
            });
          }
          if ("method" in changed || "dnsAccountId" in changed) form.setFieldValue("cloudflareToken", "");
        }}
      >
        <div className={styles.columns}>
          <Form.Item name="name" label={tr("证书名称")} rules={[{ required: true, whitespace: true, message: tr("请输入证书名称") }]}>
            <Input placeholder="example.com" maxLength={128} readOnly={renewal} />
          </Form.Item>
          <Form.Item name="keyType" label={tr("密钥算法")} rules={[{ required: true }]}>
            <Select disabled={saving || origin} options={[
              { value: "EC256", label: "ECDSA P-256" },
              { value: "EC384", label: "ECDSA P-384" },
              ...[2048, 3072, 4096].map((size) => ({ value: `RSA${size}`, label: `RSA ${size}` })),
            ]} />
          </Form.Item>
        </div>
        <Form.Item label={tr("域名")} htmlFor={`${formId}_domains`} required>
          <div className={styles.domain}>
            <Form.Item name="domains" rules={[
              { required: true, whitespace: true, message: tr("请输入域名") },
              { validator: (_, value: string) => method === "http" && value?.includes("*")
                ? Promise.reject(new Error(tr("通配符域名请选择自动 DNS 或手动 DNS 验证"))) : Promise.resolve() },
            ]} dependencies={["method", "ca"]}>
              <Input placeholder="example.com, *.example.com" />
            </Form.Item>
            <Select<string | null>
              aria-label={tr("从网站选择")} placeholder={tr("从网站选择")} value={null}
              onSelect={(name) => { if (name) selectWebsite(name); }}
              notFoundContent={tr("当前服务器暂无网站")} suffixIcon={<Globe size={14} />}
              popupMatchSelectWidth={300}
              options={websites.map((w) => ({ value: w.name, label: `${w.name} · ${w.domains.join(", ")}` }))}
            />
          </div>
        </Form.Item>
        <div className={styles.columns}>
          <Form.Item name="ca" label={tr("证书颁发机构")} rules={[{ required: true }]}>
            <Select options={MANAGED_CERT_ISSUERS.map((item) => ({ value: item.id, label: item.title }))} />
          </Form.Item>
          {origin ? (
            <Form.Item label={tr("验证方式")}><Input value="Cloudflare API" disabled /></Form.Item>
          ) : (
            <Form.Item
              name="acmeAccountId" label={<>{tr("ACME 账户")}{manage("acme")}</>}
              rules={[{ required: selectedCA.id === "custom", message: tr("请添加并选择自定义 ACME 账户") }]}
            >
              <Select placeholder={tr("请选择自定义账户")} notFoundContent={tr("请先添加 ACME 账户")} options={[
                ...(selectedCA.id === "custom" ? [] : [{ value: "", label: tr("默认账户（自动注册）") }]),
                ...acme.map((a) => ({ value: a.id, label: `${a.name} · ${a.email}` })),
              ]} />
            </Form.Item>
          )}
        </div>
        <div className={styles.validation}>
          {origin ? (
            <Typography.Text type="secondary">{selectedCA.extra}</Typography.Text>
          ) : (
            <Form.Item name="method" label={tr("验证方式")} rules={[{ required: true }]}>
              <Segmented block options={[
                { value: "http", label: tr("HTTP 验证"), icon: <Globe size={14} /> },
                { value: "dns", label: tr("自动 DNS"), icon: <KeyRound size={14} /> },
                { value: "manual", label: tr("手动 DNS"), icon: <ListChecks size={14} /> },
              ]} />
            </Form.Item>
          )}
          {method === "http" && (
            <div className={styles.http}>
              <Form.Item name="httpPort" label={tr("HTTP 入口端口")} rules={[{ required: true, message: tr("请输入端口") }]}>
                <InputNumber min={1} max={65535} precision={0} />
              </Form.Item>
              <Typography.Text type="secondary">{tr("域名需指向当前服务器，公网 80 端口需能访问此入口。通配符域名请使用 DNS 验证。")}</Typography.Text>
            </div>
          )}
          {method === "dns" && (
            <Form.Item name="dnsAccountId" label={<>{tr("DNS 账户")}{manage("dns")}</>}
              rules={[{ required: true, message: tr("请选择 DNS 账户") }]}
              extra={tr("自动添加并清理 TXT 记录，支持通配符域名，无需开放 80 端口。")}
            >
              <Select placeholder={tr("选择 DNS 服务商账户")} options={[
                ...dns.map((a) => ({ value: a.id, label: `${dnsProviders[a.provider]?.label ?? a.provider} · ${a.name}` })),
                { value: "inline", label: tr("Cloudflare · 单独输入 API Token") },
              ]} />
            </Form.Item>
          )}
          {method === "manual" && (
            <div className={styles.hint}>
              <Info size={16} />
              <span>{tr("无需提供 DNS 密钥。获取 TXT 记录后，在域名服务商处手动添加。每次续期都需要重新验证，无法自动续期。")}</span>
            </div>
          )}
          {(method === "origin" || (method === "dns" && dnsId === "inline")) && (
            <CloudflareTokenField
              connection={connection}
              getName={() => form.getFieldValue("name")}
              getToken={() => form.getFieldValue("cloudflareToken")}
              getDomains={() => certDomains(form.getFieldValue("domains") ?? "")}
              method={method}
              hasSavedToken={hasSavedToken}
              detail={hasSavedToken ? tr("留空使用远端保存的 Token。") : tr("开启自动续期时，Token 会保存到远端。")}
            />
          )}
        </div>
        {method !== "manual" && (
          <div className={styles.row}>
            <Space size={10}>
              <Form.Item name="autoRenewEnabled" valuePropName="checked" noStyle><Switch aria-label={tr("自动续期")} /></Form.Item>
              <Typography.Text strong>{tr("自动续期")}</Typography.Text>
              <Typography.Text type="secondary">{tr("由服务器的 root 定时任务每天检查")}</Typography.Text>
            </Space>
            {autoRenew && (
              <Space size={8}>
                {tr("提前")}
                <Form.Item name="renewBeforeDays" noStyle rules={[{ required: true, message: tr("请填写天数") }]}>
                  <InputNumber min={1} max={89} precision={0} aria-label={tr("提前续期天数")} />
                </Form.Item>
                {tr("天续期")}
              </Space>
            )}
          </div>
        )}
        <DeploymentFields />
      </Form>
      {issuing ? (
        <ol className="site-certs-issue-steps" aria-live="polite">
          {steps.map((step) => {
            const { title, detail } = certIssueStepText(step);
            return (
              <li
                key={step.step}
                className={`site-certs-issue-step is-${step.status}`}
              >
                <span className="site-certs-issue-step-icon" aria-hidden>
                  {step.status === "running" ? (
                    <LoadingIcon />
                  ) : step.status === "done" ? (
                    <Check size={14} />
                  ) : step.status === "error" ? (
                    <X size={14} />
                  ) : (
                    <Circle size={10} />
                  )}
                </span>
                <div className="site-certs-issue-step-copy">
                  <strong>{title}</strong>
                  {detail ? <span>{detail}</span> : null}
                  {step.status === "running" && elapsedSeconds > 0 ? (
                    <span>{tr("已等待 {0} 秒", elapsedSeconds)}</span>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ol>
      ) : null}
      {error ? (
        <div className="site-certs-issue-error" role="alert">
          {localizeMessage(error)}
        </div>
      ) : null}
    </>
  );
}

type SelfSignedCertModalProps = {
  open: boolean;
  form: FormInstance<SelfSignedCertFormValues>;
  connection?: ConnectionPayload;
  cas: SiteCertsCa[];
  saving: boolean;
  onSave: () => void;
  onCancel: () => void;
};

export function SelfSignedCertModal({
  open,
  form,
  connection,
  cas,
  saving,
  onSave,
  onCancel,
}: SelfSignedCertModalProps) {
  const nameEditedRef = useRef(false);
  useEffect(() => {
    if (open) {
      nameEditedRef.current = false;
    }
  }, [open]);

  return (
    <Modal
      title={tr("签发自签证书")}
      open={open}
      width={760}
      className="site-certs-form-modal"
      okText={tr("签发证书")}
      cancelText={tr("取消")}
      confirmLoading={saving}
      onOk={onSave}
      onCancel={onCancel}
      afterClose={() => form.resetFields()}
      destroyOnHidden
    >
      <Form
        form={form}
        className="site-certs-website-form"
        layout="vertical"
        initialValues={{
          name: defaultNameFromHost(connection?.host ?? ""),
          hosts: connection?.host ?? "",
        }}
        onValuesChange={(changed, values) => {
          if (Object.prototype.hasOwnProperty.call(changed, "name")) {
            nameEditedRef.current = true;
          }
          if (Object.prototype.hasOwnProperty.call(changed, "hosts")) {
            syncCertNameFromHost(form, values.hosts, nameEditedRef.current);
          }
        }}
      >
        <Form.Item
          name="caId"
          label={tr("签发 CA")}
          rules={[{ required: true, message: tr("请选择本地 CA") }]}
        >
          <Select options={localCaOptions(cas)} placeholder={tr("选择本地 CA")} />
        </Form.Item>
        <Form.Item
          name="name"
          label={tr("证书名称")}
          rules={[{ required: true, message: tr("请输入证书名称") }]}
          extra={tr("同一连接下重名会覆盖服务器记录和远端证书文件，提交时需要再次确认。")}
        >
          <Input placeholder="default" />
        </Form.Item>
        <Form.Item
          name="hosts"
          label={tr("域名/IP")}
          rules={[{ required: true, message: tr("请输入域名或 IP") }]}
          extra={tr("多个域名或 IP 用逗号分隔。")}
        >
          <Input placeholder={connection?.host ?? "example.com, 127.0.0.1"} />
        </Form.Item>
      </Form>
    </Modal>
  );
}

function syncCertNameFromHost(
  form: Pick<FormInstance, "setFieldValue">,
  value: string | undefined,
  nameEdited: boolean,
) {
  if (nameEdited) {
    return;
  }
  const nextName = defaultNameFromHost(value || "");
  form.setFieldValue("name", nextName);
}
