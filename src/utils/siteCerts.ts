import { getLocale, localizeMessage, tr } from "../i18n";
import type {
  CertificateSettings,
  ConnectionPayload,
  SiteCertsCertRecord,
  SiteCertsCertRemoteStatus,
  SiteCertsIssueProgressEvent,
  SiteCertsIssueStep,
} from "../types";

export const PUBLIC_CERT_ISSUE_STEPS: Array<Pick<SiteCertsIssueStep, "step" | "title">> = [
  { step: "starting", get title() { return tr("开始申请"); } },
  { step: "lock", get title() { return tr("等待证书操作锁"); } },
  { step: "prepare-nginx", get title() { return tr("准备验证环境"); } },
  { step: "reach-acme", get title() { return tr("探测证书颁发机构"); } },
  { step: "register-account", get title() { return tr("连接证书颁发机构"); } },
  { step: "create-order", get title() { return tr("创建证书订单"); } },
  { step: "write-challenge", get title() { return tr("写入验证文件"); } },
  { step: "verify-local", get title() { return tr("本机验证预检"); } },
  { step: "verify-public", get title() { return tr("公网验证预检"); } },
  { step: "submit-challenge", get title() { return tr("提交验证请求"); } },
  { step: "wait-auth", get title() { return tr("等待验证结果"); } },
  { step: "wait-order", get title() { return tr("等待订单就绪"); } },
  { step: "finalize", get title() { return tr("签发并下载证书"); } },
  { step: "auto-renew", get title() { return tr("安装自动续期"); } },
  { step: "save", get title() { return tr("保存并部署到远端"); } },
  { step: "done", get title() { return tr("申请完成"); } },
];

export const CLOUDFLARE_ORIGIN_CA = "cloudflare-origin";
export type CloudflareCertMethod = "dns" | "origin";

const ORIGIN_CERT_ISSUE_STEPS = [
  { step: "starting", get title() { return tr("开始申请"); } },
  { step: "lock", get title() { return tr("等待证书操作锁"); } },
  { step: "origin-csr", get title() { return tr("生成私钥和 CSR"); } },
  { step: "origin-request", get title() { return tr("向 Cloudflare 申请源站证书"); } },
  { step: "auto-renew", get title() { return tr("安装自动续期"); } },
  { step: "save", get title() { return tr("保存并部署到远端"); } },
  { step: "done", get title() { return tr("申请完成"); } },
];

const DNS_CERT_ISSUE_STEPS = [
  { step: "starting", get title() { return tr("开始申请"); } },
  { step: "lock", get title() { return tr("等待证书操作锁"); } },
  { step: "reach-acme", get title() { return tr("连接证书颁发机构"); } },
  { step: "register-account", get title() { return tr("连接证书颁发机构"); } },
  { step: "create-order", get title() { return tr("创建证书订单"); } },
  { step: "write-dns", get title() { return tr("添加 DNS 验证记录"); } },
  { step: "wait-dns", get title() { return tr("等待 DNS 生效"); } },
  { step: "submit-challenge", get title() { return tr("提交验证请求"); } },
  { step: "wait-auth", get title() { return tr("等待验证结果"); } },
  { step: "wait-order", get title() { return tr("等待订单就绪"); } },
  { step: "finalize", get title() { return tr("签发并下载证书"); } },
  { step: "auto-renew", get title() { return tr("安装自动续期"); } },
  { step: "save", get title() { return tr("保存并部署到远端"); } },
  { step: "done", get title() { return tr("申请完成"); } },
];

type IssueProgress = Pick<SiteCertsIssueProgressEvent, "step" | "title" | "detail">;

// Keep the preset's title getter live if the language changes during issuance.
function issueStep(source: IssueProgress, status: SiteCertsIssueStep["status"], detail = source.detail): SiteCertsIssueStep {
  return { step: source.step, get title() { return source.title; }, detail, status };
}

export function createPublicCertIssueSteps(
  method: CertificateSettings["method"] = "http",
  autoRenew = true,
): SiteCertsIssueStep[] {
  const steps = method === "dns" || method === "manual" ? DNS_CERT_ISSUE_STEPS
    : method === "origin" ? ORIGIN_CERT_ISSUE_STEPS : PUBLIC_CERT_ISSUE_STEPS;
  return steps
    .filter((item) => autoRenew || item.step !== "auto-renew")
    .map((item) => issueStep(item, "pending"));
}

// Other steps carry certificate names, CA identifiers or domains in detail.
// Preserve unrecognized event payloads from newer helpers as well.
const messageDetailSteps = new Set([
  "starting", "lock", "prepare-nginx", "wait-dns", "submit-challenge",
  "wait-auth", "wait-order", "finalize", "auto-renew", "save", "done",
]);

export function certIssueStepText({ step, title, detail, status }: SiteCertsIssueStep) {
  return {
    title: localizeMessage(title),
    detail: detail && (status === "error" || messageDetailSteps.has(step)) ? localizeMessage(detail) : detail,
  };
}

export function sanitizeCertIssueError(error: string) {
  const withoutProgress = String(error).replace(/starssh-progress:\{.*?\}/g, " ");
  const lines = withoutProgress
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.join("\n").replace(/[ \t]{2,}/g, " ").trim();
}

export function applyCertIssueProgress(
  steps: SiteCertsIssueStep[],
  event: IssueProgress,
  status: SiteCertsIssueStep["status"] = "running",
): SiteCertsIssueStep[] {
  const index = steps.findIndex((item) => item.step === event.step);
  const next = steps.map((item, itemIndex) => {
    if (itemIndex === index) {
      return issueStep(event.title ? event : item, status, event.detail || item.detail);
    }
    const completed = index < 0 ? item.status === "running"
      : itemIndex < index && (item.status === "pending" || item.status === "running");
    return completed ? issueStep(item, "done") : item;
  });
  if (index < 0) next.push(issueStep(event, status));
  return next;
}

export type SiteCertKind = SiteCertsCertRecord["certType"];

export type PublicCertAcmeCA = {
  id: string;
  title: string;
  extra: string;
  needsEab: boolean;
  needsEmail: boolean;
};

export const PUBLIC_CERT_ACME_CAS: PublicCertAcmeCA[] = [
  {
    id: "letsencrypt",
    title: "Let's Encrypt",
    get extra() { return tr("同一组域名 168 小时内最多签发 5 张。限额满了会返回错误，不会改用其他颁发机构。"); },
    needsEab: false,
    needsEmail: false,
  },
  {
    id: "zerossl",
    title: "ZeroSSL",
    get extra() { return tr("免费 DV，不需要单独申请账号凭证。Let's Encrypt 限额用尽时可改选这项再申请。"); },
    needsEab: false,
    needsEmail: false,
  },
  {
    id: "custom",
    get title() { return tr("自定义 ACME"); },
    get extra() { return tr("通过 ACME 账户指定颁发机构的目录地址。"); },
    needsEab: false,
    needsEmail: true,
  },
];

const CLOUDFLARE_ORIGIN_ISSUER = {
  id: CLOUDFLARE_ORIGIN_CA,
  title: "Cloudflare Origin CA",
  get extra() { return tr("签发有效期为 365 天的源站证书，适用于 Cloudflare 橙云代理和 Full (strict)。浏览器直连源站时不会信任此证书。"); },
};

export const MANAGED_CERT_ISSUERS = [
  ...PUBLIC_CERT_ACME_CAS, CLOUDFLARE_ORIGIN_ISSUER,
];

export function managedCertIssuer(id?: string) {
  return MANAGED_CERT_ISSUERS.find((item) => item.id === id) ?? publicCertAcmeCA(id);
}

export function managedCertIssuerId(record: SiteCertsCertRecord) {
  if (record.certType === "cloudflareOrigin") return CLOUDFLARE_ORIGIN_CA;
  return publicCertAcmeCA(record.acmeCa).id;
}

export function certificateMethod(record: SiteCertsCertRecord): CertificateSettings["method"] {
  if (record.certType === "cloudflareOrigin") return "origin";
  return record.settings?.method ?? (record.cloudflareDns ? "dns" : "http");
}

export function certVerificationLabel(record: SiteCertsCertRecord) {
  if (!canRenewCert(record)) return "—";
  return { origin: "Cloudflare API", http: "HTTP", dns: tr("自动 DNS"), manual: tr("手动 DNS") }[certificateMethod(record)];
}

export function certRecordDomains(record: SiteCertsCertRecord) {
  return record.hosts.join(", ") || tr("未识别域名");
}

export function certRecordIssuer(record: SiteCertsCertRecord) {
  const kind = record.certType;
  if (kind === "cluster") return tr("集群分发");
  if (kind === "external") return tr("外部证书");
  if (kind === "selfSigned") return tr("自签证书");
  return managedCertIssuer(managedCertIssuerId(record)).title;
}

export function canRenewCert(record: SiteCertsCertRecord) {
  const kind = record.certType;
  return kind === "public" || kind === "cloudflareOrigin";
}

export function formatRecordExpiry(record: SiteCertsCertRecord, status?: SiteCertsCertRemoteStatus) {
  const value = status?.files.serverCert?.notAfter ?? record.expiresAt;
  if (!value) return tr("未知");
  const date = typeof value === "number" ? new Date(value * 1000) : new Date(value);
  return Number.isNaN(date.getTime()) ? tr("未知") : date.toLocaleString(getLocale());
}

export function publicCertAcmeCA(id?: string): PublicCertAcmeCA {
  const normalized = (id || "letsencrypt").trim().toLowerCase();
  return (
    PUBLIC_CERT_ACME_CAS.find((item) => item.id === normalized) ??
    PUBLIC_CERT_ACME_CAS[0]
  );
}

export function splitCommaList(value?: string) {
  return (value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function sanitizeCertName(value: string) {
  return (
    value
      .trim()
      .replace(/[^a-zA-Z0-9._-]/gu, "_")
      .replace(/^[._]+|[._]+$/g, "") || "default"
  );
}

export function sanitizeWebsiteName(value: string) {
  const sanitized = Array.from(value.trim())
    .map((character) =>
      /^[a-zA-Z0-9._-]$/.test(character) ? character : "_",
    )
    .join("")
    .replace(/^[._]+|[._]+$/g, "");
  return sanitized || "default";
}

export function defaultNameFromHost(value?: string) {
  const host = splitCommaList(value)[0] || value || "default";
  return sanitizeCertName(host.replace(/^\*\./, ""));
}

export function defaultCertDir(
  _connection: ConnectionPayload | undefined,
  name: string,
) {
  const cleanName = sanitizeCertName(name || "default");
  return `/var/lib/star-ssh/certs/${cleanName}`;
}
