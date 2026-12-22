import { expect, it } from "vitest";
import type { SiteCertsCertRecord } from "../../types";
import { certRecordIssuer, certVerificationLabel } from "../../utils/siteCerts";
import { managedIssueOptions, publicCertDefaults } from "./certRequest";

const form = {
  ...publicCertDefaults("example.org"),
  domains: " example.org，*.example.org\nexample.org ",
  ca: "zerossl",
  acmeAccountId: "zero",
  cloudflareToken: "must not leak",
  dnsAccountId: "dns1",
  keyType: "RSA3072" as const,
  directories: "/etc/example\n  /srv/app/certs \n",
  script: "test -s \"$STARSSH_CERT_PATH\"\r\n",
};

it("keeps the CA and DNS provider independent and omits unrelated credentials", () => {
  const options = managedIssueOptions({ ...form, method: "dns" }, "stale");
  expect(options).toMatchObject({
    name: "example.org", domains: ["example.org", "*.example.org"], httpPort: 0,
    ca: "zerossl", autoRenewEnabled: true, renewBeforeDays: 30,
    settings: {
      method: "dns", acmeAccountId: "zero", dnsAccountId: "dns1", keyType: "RSA3072",
      directories: ["/etc/example", "/srv/app/certs"], script: "test -s \"$STARSSH_CERT_PATH\"\n",
    },
  });
  expect(options.orderId).toBeUndefined();
  expect(options.cloudflareToken).toBeUndefined();
  expect(managedIssueOptions({ ...form, method: "dns", dnsAccountId: "inline" }).cloudflareToken).toBe(form.cloudflareToken);
});

it("binds the second manual step to the order without auto-renew or DNS credentials", () => {
  const options = managedIssueOptions({ ...form, method: "manual" }, "order");
  expect(options.orderId).toBe("order");
  expect(options.autoRenewEnabled).toBe(false);
  expect(options.settings.dnsAccountId).toBeUndefined();
  expect(options.settings.acmeAccountId).toBe("zero");
  expect(options.cloudflareToken).toBeUndefined();
  expect(managedIssueOptions(form).httpPort).toBe(80);
  expect(managedIssueOptions(form).settings.dnsAccountId).toBeUndefined();
});

it("uses the fixed origin CA method and key when other form fields were previously selected", () => {
  const options = managedIssueOptions({ ...form, ca: "cloudflare-origin", method: "manual" });
  expect(options.settings).toMatchObject({ method: "origin", keyType: "EC256" });
  expect(options.cloudflareToken).toBe(form.cloudflareToken);
  expect(options.settings.acmeAccountId).toBeUndefined();
  expect(options.settings.dnsAccountId).toBeUndefined();
});

it("reopens existing Cloudflare DNS records and preserves new named profiles on renewal", () => {
  const legacy = { name: "www", certType: "public", hosts: ["example.org"], cloudflareDns: true } as SiteCertsCertRecord;
  expect(publicCertDefaults("", legacy)).toMatchObject({ ca: "letsencrypt", method: "dns", dnsAccountId: "inline" });
  const opts = managedIssueOptions({ ...form, method: "dns", ca: "custom" });
  const record = { ...legacy, acmeCa: "custom", cloudflareDns: false, settings: opts.settings };
  expect(certRecordIssuer(record)).toBe("自定义 ACME");
  expect(certVerificationLabel(record)).toBe("自动 DNS");
  expect(managedIssueOptions(publicCertDefaults("", record)).settings).toEqual(opts.settings);
});
