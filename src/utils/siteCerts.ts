import type {
  ConnectionPayload,
  SiteCertsCertRecord,
  SiteCertsCertRemoteStatus,
  SiteCertsIssueProgressEvent,
  SiteCertsIssueStep,
} from "../types";

export const PUBLIC_CERT_ISSUE_STEPS: Array<Pick<SiteCertsIssueStep, "step" | "title">> = [
  { step: "starting", title: "开始申请" },
  { step: "lock", title: "等待证书操作锁" },
  { step: "prepare-nginx", title: "准备验证环境" },
  { step: "reach-acme", title: "探测证书颁发机构" },
  { step: "register-account", title: "连接证书颁发机构" },
  { step: "create-order", title: "创建证书订单" },
  { step: "write-challenge", title: "写入验证文件" },
  { step: "verify-local", title: "本机验证预检" },
  { step: "verify-public", title: "公网验证预检" },
  { step: "submit-challenge", title: "提交验证请求" },
  { step: "wait-auth", title: "等待验证结果" },
  { step: "wait-order", title: "等待订单就绪" },
  { step: "finalize", title: "签发并下载证书" },
  { step: "save", title: "保存并部署到远端" },
  { step: "auto-renew", title: "安装自动续期" },
  { step: "done", title: "申请完成" },
];

export const CLOUDFLARE_ORIGIN_CA = "cloudflare-origin";
export const CLOUDFLARE_DNS_CA = "letsencrypt-cloudflare";
export type CloudflareCertMethod = "dns" | "origin";

export function cloudflareCertMethod(ca: string): CloudflareCertMethod | undefined {
  if (ca === CLOUDFLARE_DNS_CA) return "dns";
  if (ca === CLOUDFLARE_ORIGIN_CA) return "origin";
  return undefined;
}

const ORIGIN_CERT_ISSUE_STEPS = [
  { step: "starting", title: "开始申请" },
  { step: "lock", title: "等待证书操作锁" },
  { step: "origin-csr", title: "生成私钥和 CSR" },
  { step: "origin-request", title: "向 Cloudflare 申请源站证书" },
  { step: "auto-renew", title: "安装自动续期" },
  { step: "save", title: "保存并部署到远端" },
  { step: "done", title: "申请完成" },
];

const DNS_CERT_ISSUE_STEPS = [
  { step: "starting", title: "开始申请" },
  { step: "lock", title: "等待证书操作锁" },
  { step: "reach-acme", title: "连接 Let's Encrypt" },
  { step: "register-account", title: "连接证书颁发机构" },
  { step: "create-order", title: "创建证书订单" },
  { step: "write-dns", title: "添加 DNS 验证记录" },
  { step: "wait-dns", title: "等待 DNS 生效" },
  { step: "submit-challenge", title: "提交验证请求" },
  { step: "wait-auth", title: "等待验证结果" },
  { step: "wait-order", title: "等待订单就绪" },
  { step: "finalize", title: "签发并下载证书" },
  { step: "auto-renew", title: "安装自动续期" },
  { step: "save", title: "保存并部署到远端" },
  { step: "done", title: "申请完成" },
];

export function createPublicCertIssueSteps(
  ca?: string,
  autoRenew = true,
): SiteCertsIssueStep[] {
  const steps = ca === CLOUDFLARE_DNS_CA ? DNS_CERT_ISSUE_STEPS
    : ca === CLOUDFLARE_ORIGIN_CA ? ORIGIN_CERT_ISSUE_STEPS : PUBLIC_CERT_ISSUE_STEPS;
  return steps
    .filter((item) => autoRenew || item.step !== "auto-renew")
    .map((item) => ({ ...item, status: "pending" }));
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
  event: Pick<SiteCertsIssueProgressEvent, "step" | "title" | "detail">,
  status: SiteCertsIssueStep["status"] = "running",
): SiteCertsIssueStep[] {
  const next = steps.map((item) => ({ ...item }));
  const index = next.findIndex((item) => item.step === event.step);
  if (index < 0) {
    next.push({
      step: event.step,
      title: event.title,
      detail: event.detail,
      status,
    });
    return next.map((item, itemIndex) =>
      itemIndex === next.length - 1
        ? item
        : item.status === "running"
          ? { ...item, status: "done" }
          : item,
    );
  }

  return next.map((item, itemIndex) => {
    if (itemIndex < index && item.status !== "done" && item.status !== "error") {
      return { ...item, status: "done" };
    }
    if (itemIndex === index) {
      return {
        ...item,
        title: event.title || item.title,
        detail: event.detail || item.detail,
        status,
      };
    }
    return item;
  });
}

export type SiteCertKind = "public" | "cloudflareOrigin" | "selfSigned" | "external";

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
    extra: "同一组域名 168 小时内最多签发 5 张。限额满了会返回错误，不会改用其他颁发机构。",
    needsEab: false,
    needsEmail: false,
  },
  {
    id: "zerossl",
    title: "ZeroSSL",
    extra: "免费 DV，不需要单独申请账号凭证。Let's Encrypt 限额用尽时可改选这项再申请。",
    needsEab: false,
    needsEmail: false,
  },
];

const CLOUDFLARE_ORIGIN_ISSUER = {
  id: CLOUDFLARE_ORIGIN_CA,
  title: "Cloudflare Origin CA",
  extra: "签发有效期为 365 天的源站证书，适用于 Cloudflare 橙云代理和 Full (strict)。浏览器直连源站时不会信任此证书。",
};

const CLOUDFLARE_DNS_ISSUER = {
  id: CLOUDFLARE_DNS_CA,
  title: "Let's Encrypt（Cloudflare DNS）",
  extra: "签发浏览器信任的公网证书，适用于灰云直连，也支持通配符。申请和续期均通过 DNS 验证，无需开放公网 80 端口。",
};

export const MANAGED_CERT_ISSUERS = [
  ...PUBLIC_CERT_ACME_CAS, CLOUDFLARE_DNS_ISSUER, CLOUDFLARE_ORIGIN_ISSUER,
];

export function managedCertIssuer(id?: string) {
  return MANAGED_CERT_ISSUERS.find((item) => item.id === id) ?? publicCertAcmeCA(id);
}

export function managedCertIssuerId(record: SiteCertsCertRecord) {
  if (record.certType === "cloudflareOrigin") return CLOUDFLARE_ORIGIN_CA;
  if (record.cloudflareDns) return CLOUDFLARE_DNS_CA;
  return publicCertAcmeCA(record.acmeCa).id;
}

export function certRecordDomains(record: SiteCertsCertRecord) {
  return record.hosts.join(", ") || "未识别域名";
}

export function certRecordIssuer(record: SiteCertsCertRecord) {
  const kind = certRecordKind(record);
  if (kind === "external") return "外部证书";
  if (kind === "selfSigned") return "自签证书";
  return managedCertIssuer(managedCertIssuerId(record)).title;
}

export function canRenewCert(record: SiteCertsCertRecord) {
  const kind = certRecordKind(record);
  return kind === "public" || kind === "cloudflareOrigin";
}

export function formatRecordExpiry(record: SiteCertsCertRecord, status?: SiteCertsCertRemoteStatus) {
  const value = status?.files.serverCert?.notAfter ?? record.expiresAt;
  if (!value) return "未知";
  const date = typeof value === "number" ? new Date(value * 1000) : new Date(value);
  return Number.isNaN(date.getTime()) ? "未知" : date.toLocaleString();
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

export function certRecordKind(record: SiteCertsCertRecord): SiteCertKind {
  if (
    record.certType === "public" ||
    record.certType === "cloudflareOrigin" ||
    record.certType === "selfSigned" ||
    record.certType === "external"
  ) {
    return record.certType;
  }
  return "selfSigned";
}
