import { describe, expect, it } from "vitest";
import { normalizeWebsiteRecord, websiteCertificateExpiry, type SiteCertsWebsiteResponse } from "./siteWebsites";

const site: SiteCertsWebsiteResponse = {
  name: "demo",
  domain: "example.com",
  target: "localhost:3000",
  port: 443,
  configPath: "/nginx/demo.conf",
  enabled: true,
  createdAt: "",
  updatedAt: "",
};

describe("website response normalization", () => {
  it("converts the legacy fields and the equivalent explicit fields to the same record", () => {
    const legacy = normalizeWebsiteRecord(site);
    expect(legacy).toMatchObject({
      domains: ["example.com"], type: "proxy", backendMode: "direct", backendProtocol: "http",
      httpEnabled: false, httpsEnabled: true, httpsPort: 443, nginxOptions: {},
    });
    expect(legacy).not.toHaveProperty("domain");
    expect(legacy).not.toHaveProperty("port");
    expect(normalizeWebsiteRecord({
      ...site, domain: "old.example.com", port: 0,
      domains: ["example.com"], type: "proxy", backendMode: "direct", backendProtocol: "http",
      httpEnabled: false, httpPort: null, httpsEnabled: true, httpsPort: 443, nginxOptions: {},
    })).toEqual(legacy);
  });

  it("uses the old domain for an empty list and infers a static site from its root", () => {
    expect(normalizeWebsiteRecord({ ...site, domains: [], staticRoot: "/srv/www" }))
      .toMatchObject({ domains: ["example.com"], type: "static" });
  });

  it("honors explicitly disabled entries even when ports are present", () => {
    const website = normalizeWebsiteRecord({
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
      const website = normalizeWebsiteRecord({ ...site, certExpiresAt: expiresIn(days) });
      expect(websiteCertificateExpiry(website, now)?.color).toBe(color);
    },
  );

  it("omits the tag for HTTP-only sites and sites without a certificate", () => {
    const httpOnly = normalizeWebsiteRecord({ ...site, httpPort: 80, certExpiresAt: expiresIn(10) });
    expect(websiteCertificateExpiry(httpOnly, now)).toBeUndefined();
    expect(websiteCertificateExpiry(normalizeWebsiteRecord(site), now)).toBeUndefined();
  });
});

describe("website browser URL", () => {
  it("prefers HTTPS and preserves a non-default port", () => {
    expect(normalizeWebsiteRecord({ ...site, httpEnabled: true, httpsEnabled: true, httpsPort: 8443 }).primaryUrl)
      .toBe("https://example.com:8443/");
  });

  it("opens the HTTP entry for HTTP-only sites", () => {
    expect(normalizeWebsiteRecord({ ...site, httpPort: 80, httpsEnabled: false }).primaryUrl).toBe("http://example.com/");
  });

  it("uses the legacy browser port without inventing an HTTP form value", () => {
    const website = normalizeWebsiteRecord({
      ...site, port: 8080, httpEnabled: true, httpsEnabled: false, httpsPort: 8443,
    });
    expect(website.primaryUrl).toBe("http://example.com:8080/");
    expect(website.httpPort).toBeUndefined();
    expect(website.httpsPort).toBe(8443);
  });

  it("skips wildcard aliases and allows an IPv6 address", () => {
    expect(normalizeWebsiteRecord({ ...site, domains: ["*.example.com", "2001:db8::1"] }).primaryUrl)
      .toBe("https://[2001:db8::1]/");
  });
});
