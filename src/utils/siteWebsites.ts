import type { SiteCertsWebsiteRecord } from "../types";

export function withWebsiteUrl(website: SiteCertsWebsiteRecord): SiteCertsWebsiteRecord {
  const { domains, httpEnabled, httpPort, httpsEnabled, httpsPort } = website;
  const primaryUrl = httpsEnabled && httpsPort ? websiteUrl(domains, "https", httpsPort)
    : httpEnabled && httpPort ? websiteUrl(domains, "http", httpPort) : undefined;
  return { ...website, primaryUrl };
}

function websiteUrl(domains: string[], scheme: "http" | "https", port: number) {
  for (const value of domains) {
    const domain = value.trim();
    if (!domain || /[*/\\?#@\s]/u.test(domain)) continue;
    const host = domain.includes(":") && !domain.startsWith("[") ? `[${domain}]` : domain;
    try {
      return new URL(`${scheme}://${host}:${port}`).href;
    } catch {
      // A later server name may still be usable in the browser.
    }
  }
  return undefined;
}

export function websiteCertificateExpiry(website: SiteCertsWebsiteRecord, now = Date.now()) {
  if (!website.httpsEnabled || website.certExpiresAt == null) return undefined;

  const date = new Date(website.certExpiresAt * 1000);
  if (Number.isNaN(date.getTime())) return undefined;

  const daysLeft = (date.getTime() - now) / (24 * 60 * 60 * 1000);
  return { date, color: daysLeft <= 10 ? "error" : daysLeft <= 30 ? "warning" : "success" };
}
