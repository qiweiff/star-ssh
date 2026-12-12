import type { SiteCertsWebsiteRecord } from "../types";

type NormalizedFields = Pick<SiteCertsWebsiteRecord,
  "domains" | "type" | "backendMode" | "backendProtocol" |
  "httpEnabled" | "httpsEnabled" | "httpsPort" | "nginxOptions"
>;

export type SiteCertsWebsiteResponse = Omit<SiteCertsWebsiteRecord, keyof NormalizedFields | "httpPort" | "primaryUrl"> &
  Partial<NormalizedFields> & {
    domain?: string;
    port: number;
    httpPort?: number | null;
  };

export function normalizeWebsiteRecord(response: SiteCertsWebsiteResponse): SiteCertsWebsiteRecord {
  const { domain, port, httpPort, ...website } = response;
  const domains = (website.domains?.length ? website.domains : domain ? [domain] : []).filter(Boolean);
  const httpEnabled = website.httpEnabled ?? Boolean(httpPort);
  const httpsEnabled = website.httpsEnabled ?? Boolean(website.httpsPort || (!httpEnabled && port));
  const httpsPort = website.httpsPort || port;
  return {
    ...website,
    domains,
    type: website.type ?? (website.staticRoot ? "static" : "proxy"),
    backendMode: website.backendMode ?? "direct",
    backendProtocol: website.backendProtocol ?? "http",
    httpEnabled,
    httpPort: httpPort ?? undefined,
    httpsEnabled,
    httpsPort,
    nginxOptions: website.nginxOptions ?? {},
    // A legacy port can open the site in the browser without being a configured HTTP port.
    primaryUrl: httpsEnabled ? websiteUrl(domains, "https", httpsPort)
      : httpEnabled ? websiteUrl(domains, "http", httpPort || port) : undefined,
  };
}

function websiteUrl(domains: string[], scheme: "http" | "https", port: number) {
  for (const value of domains) {
    const domain = value.trim();
    if (!domain || /[*/\\?#@\s]/u.test(domain)) continue;
    const host = domain.includes(":") && !domain.startsWith("[") ? `[${domain}]` : domain;
    try {
      return new URL(`${scheme}://${host}${port ? `:${port}` : ""}`).href;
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
