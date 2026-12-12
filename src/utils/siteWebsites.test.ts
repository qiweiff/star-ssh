import { describe, expect, it } from "vitest";
import type { SiteCertsWebsiteRecord } from "../types";
import { withWebsiteUrl, websiteCertificateExpiry } from "./siteWebsites";

const site = {
  revision: "example",
  name: "demo",
  domains: ["example.com"],
  type: "proxy",
  backendMode: "direct",
  backendProtocol: "http",
  target: "localhost:3000",
  httpEnabled: false,
  httpsEnabled: true,
  httpsPort: 443,
  nginxOptions: {},
  configPath: "/nginx/demo.conf",
  enabled: true,
  createdAt: "",
  updatedAt: "",
} satisfies SiteCertsWebsiteRecord;

describe("website entry selection", () => {
  it("honors explicitly disabled entries even when ports are present", () => {
    const website = withWebsiteUrl({
      ...site, httpEnabled: false, httpPort: 8080, httpsEnabled: false, httpsPort: 8443,
    });
    expect(website).toMatchObject({ httpEnabled: false, httpPort: 8080, httpsEnabled: false, httpsPort: 8443 });
    expect(website.primaryUrl).toBeUndefined();
  });
});

describe("website certificate expiry", () => {
  const now = Date.UTC(2026, 10, 21);
  const expiresIn = (days: number) => now / 1000 + days * 86400;

  it.each([[-1, "error"], [10, "error"], [11, "warning"], [30, "warning"], [31, "success"]])(
    "uses %s days remaining to select %s",
    (days, color) => {
      const website = withWebsiteUrl({ ...site, certExpiresAt: expiresIn(days) });
      expect(websiteCertificateExpiry(website, now)?.color).toBe(color);
    },
  );

  it("omits the tag for HTTP-only sites and sites without a certificate", () => {
    const httpOnly = withWebsiteUrl({ ...site, httpEnabled: true, httpPort: 80, httpsEnabled: false, certExpiresAt: expiresIn(10) });
    expect(websiteCertificateExpiry(httpOnly, now)).toBeUndefined();
    expect(websiteCertificateExpiry(withWebsiteUrl(site), now)).toBeUndefined();
  });
});

describe("website browser URL", () => {
  it("prefers HTTPS and preserves a non-default port", () => {
    expect(withWebsiteUrl({ ...site, httpEnabled: true, httpsEnabled: true, httpsPort: 8443 }).primaryUrl)
      .toBe("https://example.com:8443/");
  });

  it("opens the HTTP entry for HTTP-only sites", () => {
    expect(withWebsiteUrl({ ...site, httpEnabled: true, httpPort: 80, httpsEnabled: false }).primaryUrl).toBe("http://example.com/");
  });

  it("never borrows another entry's port", () => {
    const website = withWebsiteUrl({ ...site, httpEnabled: true, httpsEnabled: false });
    expect(website.primaryUrl).toBeUndefined();
  });

  it("skips wildcard aliases and allows an IPv6 address", () => {
    expect(withWebsiteUrl({ ...site, domains: ["*.example.com", "2001:db8::1"] }).primaryUrl)
      .toBe("https://[2001:db8::1]/");
  });
});
