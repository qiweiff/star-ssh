import type { SiteCertKind } from "../../utils/siteCerts";
import type { CertificateSettings, WebsiteBackendMode, WebsiteBackendProtocol, WebsiteNginxOptions } from "../../types";

export type NginxAction =
  | "start"
  | "stop"
  | "restart"
  | "reload"
  | "enable-boot"
  | "disable-boot"
  | "uninstall";

export type WebsiteFormValues = {
  name: string;
  domains: string;
  type: "proxy" | "static";
  backendMode?: WebsiteBackendMode;
  backendProtocol?: WebsiteBackendProtocol;
  directTarget?: string;
  upstreamName?: string;
  dockerTarget?: string;
  dockerNetwork?: string;
  staticRoot?: string;
  httpEnabled: boolean;
  httpPort?: number;
  httpsEnabled: boolean;
  httpsPort?: number;
  certId?: string;
  nginxOptions?: WebsiteNginxOptions;
};

export type PublicCertFormValues = {
  name: string;
  domains: string;
  ca?: string;
  keyType?: CertificateSettings["keyType"];
  method?: CertificateSettings["method"];
  acmeAccountId?: string;
  dnsAccountId?: string;
  directories?: string;
  script?: string;
  cloudflareToken?: string;
  httpPort?: number;
  autoRenewEnabled?: boolean;
  renewBeforeDays?: number;
};

export type SelfSignedCertFormValues = {
  name: string;
  hosts: string;
  caId: string;
};

export type ExternalCertFormValues = {
  name: string;
  certPath: string;
  keyPath: string;
};

export type CertFilter = "all" | SiteCertKind;
