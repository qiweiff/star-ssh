import type { CertificateSettings, SiteCertsCertRecord } from "../../types";
import {
  certificateMethod, CLOUDFLARE_ORIGIN_CA, defaultNameFromHost, managedCertIssuerId, sanitizeCertName,
} from "../../utils/siteCerts";
import type { PublicCertFormValues } from "./types";

export const dnsProviders: Record<string, string> = {
  alidns: "阿里云 DNS",
  tencentcloud: "腾讯云 DNSPod",
  huaweicloud: "华为云 DNS",
  cloudflare: "Cloudflare",
};

export function publicCertDefaults(host: string, record?: SiteCertsCertRecord): PublicCertFormValues {
  const settings = record?.settings;
  const method = record ? certificateMethod(record) : "http";
  return {
    name: record?.name ?? defaultNameFromHost(host),
    domains: record?.hosts.join(", ") ?? host,
    ca: record ? managedCertIssuerId(record) : "letsencrypt",
    method: method === "origin" ? "http" : method,
    keyType: settings?.keyType || "EC256",
    acmeAccountId: settings?.acmeAccountId || "",
    dnsAccountId: settings?.dnsAccountId || (record?.cloudflareDns ? "inline" : undefined),
    cloudflareToken: "",
    httpPort: record?.renewalHttpPort || 80,
    autoRenewEnabled: record?.autoRenewEnabled ?? true,
    renewBeforeDays: record?.renewBeforeDays || 30,
    directories: settings?.directories?.join("\n") ?? "",
    script: settings?.script ?? "",
  };
}

export function certDomains(domains: string) {
  return [...new Set(domains.split(/[,，\s]+/).filter(Boolean))];
}

export function managedIssueOptions(values: PublicCertFormValues, orderId?: string) {
  const origin = values.ca === CLOUDFLARE_ORIGIN_CA;
  const method = origin ? "origin" : values.method ?? "http";
  const inline = method === "dns" && values.dnsAccountId === "inline";
  const settings: CertificateSettings = {
    method,
    keyType: origin ? "EC256" : values.keyType || "EC256",
    acmeAccountId: !origin && values.acmeAccountId || undefined,
    dnsAccountId: method === "dns" && !inline ? values.dnsAccountId : undefined,
    directories: values.directories?.split(/\r?\n/).map((path) => path.trim()).filter(Boolean) ?? [],
    script: values.script?.replace(/\r\n/g, "\n") ?? "",
  };
  return {
    name: sanitizeCertName(values.name),
    domains: certDomains(values.domains),
    ca: values.ca ?? "letsencrypt",
    httpPort: method === "http" ? values.httpPort ?? 80 : 0,
    autoRenewEnabled: method !== "manual" && (values.autoRenewEnabled ?? true),
    renewBeforeDays: values.renewBeforeDays ?? 30,
    settings,
    cloudflareToken: origin || inline ? values.cloudflareToken?.trim() : undefined,
    orderId: method === "manual" ? orderId : undefined,
  };
}
