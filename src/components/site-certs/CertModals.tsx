import { App, Button, Form, Input, InputNumber, Select, Switch, Typography } from "antd";
import type { FormInstance } from "antd";
import { invoke } from "@tauri-apps/api/core";
import { ScopedModal as Modal } from "../../utils/tabScopedModal";
import { Check, Circle, Loader2, X } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useEffect, useId, useRef, useState } from "react";
import type { ConnectionPayload, SiteCertsCa, SiteCertsCertRecord, SiteCertsIssueStep } from "../../types";
import { localCaOptions } from "./shared";
import {
  cloudflareCertMethod,
  defaultNameFromHost,
  managedCertIssuer,
  managedCertIssuerId,
  MANAGED_CERT_ISSUERS,
  sanitizeCertName,
  splitCommaList,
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
      在 Cloudflare 创建 API Token。{method === "dns" ? (
        <>可用 Edit Zone DNS 模板，确认有 <strong>Zone → DNS → Edit</strong>，再添加 <strong>Zone → Zone → Read</strong>。Zone Resources 仅包含 DNS 验证记录所在的域名区域。</>
      ) : (
        <>权限选择 <strong>Zone → SSL and Certificates → Edit</strong>。Zone Resources 仅包含要签发的域名区域。</>
      )}
      无需填写 Zone ID。{detail}{" "}
      <Typography.Link
        href={CLOUDFLARE_TOKEN_URL}
        onClick={(event) => {
          event.preventDefault();
          void openUrl(CLOUDFLARE_TOKEN_URL);
        }}
      >
        创建 API Token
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
      message.warning("请输入 Cloudflare API Token 或填写保存过 Token 的证书名称");
      return;
    }
    const domains = method === "dns" ? getDomains() : undefined;
    if (domains?.length === 0) {
      message.warning("请先填写要校验的域名");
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
      const source = cloudflareToken ? "输入的" : "远端保存的";
      message.success(method === "dns"
        ? `${source} Token 可读取目标 Cloudflare 区域和 DNS 记录`
        : `${source} Cloudflare API Token 有效`);
    } catch (error) {
      message.error(String(error));
    } finally {
      setChecking(false);
    }
  }

  return (
    <Form.Item
      label="Cloudflare API Token"
      htmlFor={inputId}
      extra={<CloudflareTokenHelp method={method} detail={method === "dns"
        ? `${detail} 检验会读取目标区域和 DNS 记录。签发时还需要写入 TXT 记录的权限。`
        : detail} />}
    >
      <div className="site-certs-token-field">
        <Form.Item
          name="cloudflareToken"
          noStyle
          preserve={false}
          rules={[{ required: !hasSavedToken, whitespace: true, message: "请输入 Cloudflare API Token" }]}
        >
          <Input.Password id={inputId} autoComplete="off" maxLength={1024} />
        </Form.Item>
        <Button onClick={() => void verifyToken()} loading={checking} disabled={!connection || undefined}>
          检验 Token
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
      title="添加外部证书"
      open={open}
      width={760}
      className="site-certs-form-modal"
      okText="添加证书"
      cancelText="取消"
      confirmLoading={saving}
      onOk={onSave}
      onCancel={onCancel}
      afterClose={() => form.resetFields()}
      destroyOnHidden
    >
      <Form form={form} layout="vertical">
        <Form.Item
          name="name"
          label="证书名称"
          rules={[{ required: true, message: "请输入证书名称" }]}
          extra="用于在证书列表和创建网站时识别该证书。"
        >
          <Input placeholder="example.com" />
        </Form.Item>
        <Form.Item
          name="certPath"
          label="证书文件路径"
          rules={[
            { required: true, message: "请输入证书文件路径" },
            { pattern: /^\//, message: "请输入远端服务器上的绝对路径" },
          ]}
          extra="远端服务器上的证书或完整证书链文件。当前 SSH 用户需要能读取该文件。"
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
          label="私钥文件路径"
          rules={[
            { required: true, message: "请输入私钥文件路径" },
            { pattern: /^\//, message: "请输入远端服务器上的绝对路径" },
          ]}
          extra="远端服务器上的私钥文件。程序只引用该路径，不复制或续期；当前 SSH 用户需要能读取该文件。"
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

type PublicCertFormProps = {
  form: FormInstance<PublicCertFormValues>;
  connection?: ConnectionPayload;
  saving: boolean;
  steps?: SiteCertsIssueStep[];
  error?: string | null;
  certRecords: SiteCertsCertRecord[];
  renewal?: boolean;
};

type PublicCertActionsProps = {
  saving: boolean;
  cancelling?: boolean;
  onSave: () => void;
  onCancel: () => void;
  renewal?: boolean;
};

type PublicCertModalProps = PublicCertFormProps & PublicCertActionsProps & {
  open: boolean;
  afterClose: () => void;
};

export function PublicCertModal({
  open,
  saving,
  cancelling = false,
  onSave,
  onCancel,
  afterClose,
  ...formProps
}: PublicCertModalProps) {
  return (
    <Modal
      title="申请证书"
      open={open}
      width={760}
      className="site-certs-form-modal"
      mask={{ closable: !saving }}
      onCancel={onCancel}
      afterClose={afterClose}
      footer={<PublicCertActions {...{ saving, cancelling, onSave, onCancel }} />}
      destroyOnHidden
    >
      <PublicCertForm {...formProps} saving={saving} />
    </Modal>
  );
}

export function PublicCertActions({ saving, cancelling, onSave, onCancel, renewal }: PublicCertActionsProps) {
  return (
    <div className="site-certs-issue-footer">
      {(!renewal || saving) && (
        <Button onClick={onCancel} disabled={cancelling}>
          {saving ? (renewal ? "取消续期" : "取消申请") : "取消"}
        </Button>
      )}
      <Button type="primary" onClick={onSave} loading={saving} disabled={saving}>
        {renewal ? (saving ? "续期中" : "续期") : (saving ? "申请中" : "申请证书")}
      </Button>
    </div>
  );
}

export function PublicCertForm({
  form,
  connection,
  saving,
  steps = [],
  error,
  certRecords,
  renewal,
}: PublicCertFormProps) {
  const formId = useId();
  const nameEditedRef = useRef(false);
  const runningStep = steps.find((step) => step.status === "running");
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const selectedCA = managedCertIssuer(Form.useWatch("ca", form));
  const method = cloudflareCertMethod(selectedCA.id);
  const currentName = Form.useWatch("name", form);
  const hasSavedToken = !!currentName && certRecords.some((record) =>
    record.autoRenewEnabled && record.name === sanitizeCertName(currentName)
      && managedCertIssuerId(record) === selectedCA.id,
  );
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
      <Form
        form={form}
        name={formId}
        className="site-certs-website-form"
        layout="vertical"
        disabled={saving}
        initialValues={{
          name: defaultNameFromHost(connection?.host ?? ""),
          domains: connection?.host ?? "",
          ca: "letsencrypt",
          httpPort: 80,
          autoRenewEnabled: true,
          renewBeforeDays: 30,
        }}
        onValuesChange={(changed, values) => {
          if (Object.prototype.hasOwnProperty.call(changed, "name")) {
            nameEditedRef.current = true;
          }
          if (!renewal && Object.prototype.hasOwnProperty.call(changed, "domains")) {
            syncCertNameFromHost(form, values.domains, nameEditedRef.current);
          }
          if (Object.prototype.hasOwnProperty.call(changed, "ca")) {
            form.setFieldValue("cloudflareToken", "");
          }
        }}
      >
        <Form.Item
          name="name"
          label="证书名称"
          rules={[{ required: true, message: "请输入证书名称" }]}
          extra={renewal ? undefined : "同一连接下重名会覆盖服务器记录和远端证书文件，提交时需要再次确认。"}
        >
          <Input placeholder="default" readOnly={renewal} />
        </Form.Item>
        <Form.Item
          name="domains"
          label="域名"
          rules={[{ required: true, message: "请输入域名" }]}
          extra={method
            ? "多个域名用逗号分隔，可填写 *.example.com 等通配符。"
            : "多个域名用逗号分隔。HTTP-01 仅支持非通配符域名。"}
        >
          <Input placeholder={connection?.host ?? "example.com"} />
        </Form.Item>
        <Form.Item
          name="ca"
          label="签发方式"
          rules={[{ required: true, message: "请选择签发方式" }]}
          extra={selectedCA.extra}
        >
          <Select
            options={MANAGED_CERT_ISSUERS.map((item) => ({
              value: item.id,
              label: item.title,
            }))}
          />
        </Form.Item>
        {method ? (
          <CloudflareTokenField
            connection={connection}
            getName={() => form.getFieldValue("name")}
            getToken={() => form.getFieldValue("cloudflareToken")}
            getDomains={() => splitCommaList(form.getFieldValue("domains"))}
            method={method}
            hasSavedToken={hasSavedToken}
            detail={hasSavedToken
              ? "留空会使用远端保存的 Token。"
              : "开启自动续期时，Token 会保存到远端服务器。"}
          />
        ) : (
          <Form.Item
            name="httpPort"
            label="HTTP-01 入口端口"
            rules={[{ required: true, message: "请输入 HTTP-01 入口端口" }]}
            extra="公网 80 需要能访问到这个 helper nginx HTTP 入口端口。"
          >
            <InputNumber min={1} max={65535} placeholder="80" />
          </Form.Item>
        )}
        <Form.Item
          name="autoRenewEnabled"
          label="自动续期"
          valuePropName="checked"
          extra="开启后会注册远端定时任务，由服务器上的 cron 每天检查是否需要续期。"
        >
          <Switch checkedChildren="开启" unCheckedChildren="关闭" />
        </Form.Item>
        <Form.Item
          name="renewBeforeDays"
          label="提前续期天数"
          rules={[{ required: true, message: "请输入提前续期天数" }]}
          extra="默认 30 天；定时任务每天检查一次。"
        >
          <InputNumber min={1} max={89} placeholder="30" />
        </Form.Item>
      </Form>
      {issuing ? (
        <ol className="site-certs-issue-steps" aria-live="polite">
          {steps.map((step) => (
            <li
              key={step.step}
              className={`site-certs-issue-step is-${step.status}`}
            >
              <span className="site-certs-issue-step-icon" aria-hidden>
                {step.status === "running" ? (
                  <Loader2 size={14} className="site-certs-issue-spin" />
                ) : step.status === "done" ? (
                  <Check size={14} />
                ) : step.status === "error" ? (
                  <X size={14} />
                ) : (
                  <Circle size={10} />
                )}
              </span>
              <div className="site-certs-issue-step-copy">
                <strong>{step.title}</strong>
                {step.detail ? <span>{step.detail}</span> : null}
                {step.status === "running" && elapsedSeconds > 0 ? (
                  <span>已等待 {elapsedSeconds} 秒</span>
                ) : null}
              </div>
            </li>
          ))}
        </ol>
      ) : null}
      {error ? (
        <div className="site-certs-issue-error" role="alert">
          {error}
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
      title="签发自签证书"
      open={open}
      width={760}
      className="site-certs-form-modal"
      okText="签发证书"
      cancelText="取消"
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
          label="签发 CA"
          rules={[{ required: true, message: "请选择本地 CA" }]}
        >
          <Select options={localCaOptions(cas)} placeholder="选择本地 CA" />
        </Form.Item>
        <Form.Item
          name="name"
          label="证书名称"
          rules={[{ required: true, message: "请输入证书名称" }]}
          extra="同一连接下重名会覆盖服务器记录和远端证书文件，提交时需要再次确认。"
        >
          <Input placeholder="default" />
        </Form.Item>
        <Form.Item
          name="hosts"
          label="域名/IP"
          rules={[{ required: true, message: "请输入域名或 IP" }]}
          extra="多个域名或 IP 用逗号分隔。"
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
