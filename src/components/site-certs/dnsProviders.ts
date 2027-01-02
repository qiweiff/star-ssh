import { tr } from "../../i18n";
type PermissionGroup = {
  scope: string;
  actions: string[];
};

type DnsProvider = {
  label: string;
  policy: string;
  permissions: PermissionGroup[];
  note: string;
  dependencies?: PermissionGroup;
};

// Only the operations used to issue and renew DNS-01 certificates.
// A provider's API may grant broader access than the TXT records we create.
export const dnsProviders: Record<string, DnsProvider> = {
  alidns: {
    get label() { return tr("阿里云 DNS"); },
    get policy() { return tr("RAM 自定义策略"); },
    permissions: [
      { get scope() { return tr("全部资源（*）"); }, actions: ["alidns:DescribeDomains"] },
      { get scope() { return tr("指定域名"); }, actions: ["alidns:AddDomainRecord", "alidns:DeleteDomainRecord"] },
    ],
    get note() { return tr("适用于云解析 DNS。增删权限覆盖该域名的所有记录类型。若由 ESA 托管 NS，请改选「阿里云 ESA」。"); },
  },
  esa: {
    get label() { return tr("阿里云 ESA"); },
    get policy() { return tr("RAM 自定义策略"); },
    permissions: [
      { get scope() { return tr("指定站点"); }, actions: ["esa:CreateRecord", "esa:ListRecords"] },
      { get scope() { return tr("全部资源（*）"); }, actions: ["esa:ListSites", "esa:DeleteRecord"] },
    ],
    get note() { return tr("仅限 NS 托管。CNAME 加速请选择原 DNS 服务商。删除权限覆盖所有站点，建议使用专用 RAM 用户。"); },
  },
  tencentcloud: {
    get label() { return tr("腾讯云 DNSPod"); },
    get policy() { return tr("CAM 自定义策略"); },
    permissions: [
      { get scope() { return tr("指定域名"); }, actions: ["dnspod:CreateRecord", "dnspod:DescribeRecord", "dnspod:DeleteRecord"] },
    ],
    get note() { return tr("按域名 ID 限定资源。请使用腾讯云 API 密钥，DNSPod 的旧版 Token 无法用于此接口。"); },
  },
  huaweicloud: {
    get label() { return tr("华为云 DNS"); },
    get policy() { return tr("IAM 自定义策略"); },
    permissions: [
      { get scope() { return tr("查询域名"); }, actions: ["dns:zone:list"] },
      { get scope() { return tr("管理记录集"); }, actions: ["dns:recordset:create", "dns:recordset:get", "dns:recordset:delete"] },
    ],
    dependencies: {
      get scope() { return tr("删除记录集所需的云监控权限"); },
      actions: ["ces:remoteChecks:list", "ces:siteMonitorHealthCheck:get", "ces:siteMonitorHealthCheck:create", "ces:siteMonitorRule:delete", "ces:siteMonitorRule:put"],
    },
    get note() { return tr("在托管公网域名的项目中授权，区域 ID 应与该项目一致。留空时使用华南广州（cn-south-1）。"); },
  },
  cloudflare: {
    label: "Cloudflare",
    policy: "API Token",
    permissions: [
      { get scope() { return tr("查询区域"); }, actions: ["Zone → Zone → Read"] },
      { get scope() { return tr("管理记录"); }, actions: ["Zone → DNS → Edit"] },
    ],
    get note() { return tr("在 Zone Resources 中只包含需要验证的区域。若验证记录通过 CNAME 委托给其他区域，也需授权目标区域。"); },
  },
};

export function dnsPermissionText(provider: DnsProvider) {
  const groups = [...provider.permissions];
  if (provider.dependencies) groups.push(provider.dependencies);
  return [
    `${provider.label} · ${provider.policy}`,
    ...groups.map(({ scope, actions }) => [scope, ...actions].join("\n")),
    provider.note,
  ].join("\n\n");
}
