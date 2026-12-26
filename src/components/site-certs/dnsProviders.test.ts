import { expect, it } from "vitest";
import { dnsPermissionText, dnsProviders } from "./dnsProviders";

it("keeps site-scoped ESA actions separate from account-wide permissions", () => {
  const text = dnsPermissionText(dnsProviders.esa);
  expect(text).toContain("指定站点\nesa:CreateRecord\nesa:ListRecords");
  expect(text).toContain("全部资源（*）\nesa:ListSites\nesa:DeleteRecord");
  expect(text).toContain("NS 托管");
  expect(text).toContain("CNAME");
  expect(text).not.toContain("alidns:");
});

it.each([
  ["alidns", "alidns:DescribeDomains", "alidns:AddDomainRecord", "alidns:DeleteDomainRecord"],
  ["tencentcloud", "dnspod:DescribeRecord", "dnspod:CreateRecord", "dnspod:DeleteRecord"],
  ["huaweicloud", "dns:zone:list", "dns:recordset:get", "dns:recordset:create", "dns:recordset:delete", "ces:siteMonitorRule:put"],
  ["cloudflare", "Zone → Zone → Read", "Zone → DNS → Edit"],
])("copies the %s guide including required dependencies and scope notes", (provider, ...actions) => {
  const guide = dnsProviders[provider];
  const text = dnsPermissionText(guide);
  expect(text).toContain(guide.label);
  expect(text).toContain(guide.note);
  for (const action of actions) expect(text.split("\n")).toContain(action);
  expect(text).not.toContain("esa:");
});
