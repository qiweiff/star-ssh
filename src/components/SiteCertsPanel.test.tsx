import { afterEach, expect, it, vi } from "vitest";
import { isValidElement, type ReactNode } from "react";
import { hookDriver } from "../test/hookDriver";
import { selectLanguage, tr } from "../i18n";
import { NginxInstaller } from "./site-certs/NginxInstaller";
import { SiteCertsPanel } from "./SiteCertsPanel";
import { SiteCertsSidebar } from "./SiteCertsNavigation";
import { PanelTabs } from "./PanelTabs";
import { CaSection, CertsSection, NginxSection, PublicCertModal, SelfSignedCertModal, WebsiteSettingsPage, WebsitesSection } from "./SiteCertsSections";
import type { ConnectionPayload, SiteCertsWebsiteRecord } from "../types";

const ipc = vi.hoisted(() => ({
  invoke: vi.fn(),
  confirm: vi.fn(),
  form: { validateFields: vi.fn(), setFieldsValue: vi.fn(), resetFields: vi.fn() },
  message: { error: vi.fn(), success: vi.fn() },
}));
vi.mock("react", async (original) => {
  const { react } = (await import("../test/hookDriver")).hookDriver;
  return { ...await original<typeof import("react")>(), ...react, useLayoutEffect: react.useEffect };
});
vi.mock("@tauri-apps/api/core", () => ({ invoke: ipc.invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("antd", () => ({ App: { useApp: () => ({ message: ipc.message }) }, Form: { useForm: () => [ipc.form] }, Input: "input", Typography: {} }));
vi.mock("../utils/tabScopedModal", () => ({ useScopedModal: () => ({ confirm: ipc.confirm }) }));
vi.mock("../utils/workspaceActivity", () => ({ useWorkspaceActive: () => true }));
vi.mock("./PanelData", () => ({ PanelData: "panel-data" }));
vi.mock("./SiteCertsNavigation", () => ({ SiteCertsSidebar: "site-sidebar", SiteCertsToolbar: "site-toolbar" }));
vi.mock("./SiteCertsSections", () => ({
  CaSection: "local-ca",
  CertsSection: "certs",
  ExternalCertModal: "external-cert",
  NginxSection: "nginx",
  PublicCertModal: "public-cert",
  SelfSignedCertModal: "self-signed-cert",
  TrustSection: "trust",
  WebsiteSettingsPage: "website-settings",
  WebsitesSection: "websites",
}));
vi.mock("./site-certs/CertRecordModal", () => ({ CertRecordModal: "cert-record" }));
vi.mock("./PanelTabs", () => ({ PanelTabs: "panel-tabs" }));

const testWebsite = {
  revision: "initial", name: "demo", domains: ["example.test"],
  type: "proxy", backendMode: "direct", backendProtocol: "http", target: "127.0.0.1:3000",
  httpEnabled: false, httpsEnabled: true, httpsPort: 443, nginxOptions: {},
  configPath: "/etc/nginx/demo.conf", enabled: true, createdAt: "", updatedAt: "",
} satisfies SiteCertsWebsiteRecord;

afterEach(() => {
  hookDriver.reset();
  vi.resetAllMocks();
});

it("opens the existing Nginx installer from the application store", async () => {
  const connection: ConnectionPayload = {
    host: "example.test", port: 22, username: "root", authType: "password", password: "",
    privateKey: "", autoLoadFileManager: false, installStarSshHelper: true, enableX11Forwarding: false, x11Display: "",
  };
  ipc.invoke.mockImplementation(async (name) => name === "site_certs_nginx_status"
    ? { installed: false, target: { platform: "linux-amd64", repository: "debian/bookworm" } }
    : []);
  const handled = vi.fn();
  const render = () => hookDriver.render(() => SiteCertsPanel({
    connection, nginxRequest: handled.mock.calls.length ? undefined : { install: true },
    onNginxRequestHandled: handled,
  }));
  render();
  await vi.waitFor(() => expect(findElement(render(), NginxInstaller)).toBeTruthy());
  expect(handled).toHaveBeenCalledOnce();
});

it.each([[false, false], [true, false], [true, true]])("repairs certificates only when confirmed and retries with the proven revision (confirm=%s, edit=%s)", async (proceed, editing) => {
  const connection: ConnectionPayload = {
    host: "example.test", port: 22, username: "root", authType: "password", password: "",
    privateKey: "", autoLoadFileManager: false, installStarSshHelper: true, enableX11Forwarding: false, x11Display: "",
  };
  const cert = { id: "new", name: "new", certDir: "/mnt", certPath: "/mnt/new.pem", keyPath: "/mnt/new.key" };
  const old = { ...testWebsite, name: "old_15137", domains: ["old.example.test"], certPath: "/mnt/old.pem", revision: "before" };
  const unrelated = { ...testWebsite, name: "unrelated", certPath: "/mnt/other.pem" };
  const disabled = { ...old, name: "disabled", httpEnabled: true, httpPort: 80, httpsEnabled: false };
  let saveAttempts = 0;
  const nginxOptions = { http2: true, maxBodyMiB: 32 };
  ipc.form.validateFields.mockResolvedValue({
    name: editing ? old.name : "new", domains: "example.test", type: "proxy", directTarget: "127.0.0.1:8080",
    httpsEnabled: true, certId: cert.id, nginxOptions,
  });
  ipc.invoke.mockImplementation(async (command: string) => {
    switch (command) {
      case "site_certs_ca_list": return [];
      case "site_certs_cert_list": return [cert];
      case "site_certs_website_list": return [old, unrelated, disabled];
      case "site_certs_website_repair_certificate": return { revisions: { [old.name]: "repaired" } };
      case "site_certs_website_save":
        if (saveAttempts++ === 0) throw { kind: "证书", path: old.certPath };
        return {};
      case "site_certs_nginx_status": return { installed: true };
      default: return {};
    }
  });
  const render = () => hookDriver.render(() => SiteCertsPanel({ connection }));
  (findElement(render(), SiteCertsSidebar)?.onSelect as (tool: string) => void)("websites");
  await vi.waitFor(() => expect(findElement(render(), WebsitesSection)?.websites).toHaveLength(3));
  const section = findElement(render(), WebsitesSection)!;
  if (editing) (section.onConfigureWebsite as (record: unknown) => void)((section.websites as unknown[])[0]);
  else (section.onCreateWebsite as () => void)();
  (findElement(render(), WebsiteSettingsPage)?.onSave as () => void)();
  await vi.waitFor(() => expect(ipc.confirm).toHaveBeenCalledOnce());

  const dialog = ipc.confirm.mock.calls[0][0];
  expect(dialog.cancelText).toBe("取消，我自行修正");
  expect(dialog.okButtonProps.disabled).toBe(false);
  expect(saveAttempts).toBe(1);
  expect(ipc.invoke).not.toHaveBeenCalledWith("site_certs_website_repair_certificate", expect.anything());
  if (proceed) {
    await dialog.onOk();
    expect(ipc.invoke).toHaveBeenCalledWith("site_certs_website_repair_certificate", {
      request: { connection, websites: [old.name], expectedRevisions: { [old.name]: old.revision }, missingPath: old.certPath, certDir: cert.certDir, certPath: cert.certPath, keyPath: cert.keyPath },
    });
    expect(saveAttempts).toBe(2);
  }
  const saves = ipc.invoke.mock.calls.filter(([command]) => command === "site_certs_website_save");
  if (editing) expect(saves.map(([, args]) => args.request.expectedRevision)).toEqual(["before", "repaired"]);
  for (const [, args] of saves) {
    expect(args.request).toMatchObject({ httpsEnabled: true, certPath: cert.certPath, nginxOptions });
  }
});

it("keeps website settings and the form open while editing the Nginx configuration file", async () => {
  const connection = {} as ConnectionPayload;
  const website = { ...testWebsite, httpEnabled: true, httpPort: 80, httpsEnabled: false, httpsPort: 0 };
  const onOpenRemoteFile = vi.fn();
  ipc.invoke.mockImplementation(async (command) => {
    if (command === "site_certs_website_list") return [website];
    if (command === "site_certs_nginx_status") return { installed: true };
    return [];
  });
  const render = () => hookDriver.render(() => SiteCertsPanel({ connection, onOpenRemoteFile }));
  (findElement(render(), SiteCertsSidebar)!.onSelect as (tool: string) => void)("websites");
  await vi.waitFor(() => expect(findElement(render(), WebsitesSection)?.websites).toHaveLength(1));
  const section = findElement(render(), WebsitesSection)!;
  (section.onConfigureWebsite as (record: unknown) => void)((section.websites as unknown[])[0]);
  const settings = findElement(render(), WebsiteSettingsPage)!;
  (settings.onOpenConfig as (record: unknown) => void)(settings.editingWebsite);

  expect(onOpenRemoteFile).toHaveBeenCalledWith(expect.objectContaining({ path: website.configPath }), expect.any(Function));
  expect(findElement(render(), WebsiteSettingsPage)?.editingWebsite).toBe(settings.editingWebsite);
  expect(ipc.form.resetFields).not.toHaveBeenCalled();
});

it("keeps the opening revision when a manual Nginx overwrite was confirmed after another client saved", async () => {
  const connection = {} as ConnectionPayload;
  const conflict = "网站配置已更新，请重新打开最新配置后保存";
  let record = { ...testWebsite, httpEnabled: true, httpPort: 8080, httpsEnabled: false, httpsPort: 0, revision: "one" };
  ipc.form.validateFields.mockResolvedValue({ name: record.name, domains: record.domains.join(", "), type: "proxy", directTarget: record.target, httpPort: 8080, httpEnabled: true });
  ipc.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === "site_certs_website_list") return [record];
    if (cmd === "site_certs_nginx_status") return { installed: true };
    if (cmd === "site_certs_website_save") {
      if (!args.request.forceConfig) throw "CONFIG_MODIFIED";
      if (args.request.expectedRevision !== record.revision) throw conflict;
    }
    return [];
  });
  const render = () => hookDriver.render(() => SiteCertsPanel({ connection }));
  (findElement(render(), SiteCertsSidebar)!.onSelect as (tool: string) => void)("websites");
  await vi.waitFor(() => expect(findElement(render(), WebsitesSection)?.websites).toHaveLength(1));
  const section = findElement(render(), WebsitesSection)!;
  (section.onConfigureWebsite as (record: unknown) => void)((section.websites as unknown[])[0]);
  await (findElement(render(), WebsiteSettingsPage)!.onSave as () => Promise<unknown>)();
  record = { ...record, httpPort: 9090, revision: "two" };
  await ipc.confirm.mock.calls[0][0].onOk();
  expect(findElement(render(), WebsiteSettingsPage)?.saveError).toBe(conflict);
  try {
    for (const locale of ["en", "ru", "ja"] as const) {
      selectLanguage(locale);
      expect(tr(conflict)).not.toBe(conflict);
      expect(findElement(render(), WebsiteSettingsPage)?.saveError).toBe(tr(conflict));
    }
  } finally {
    selectLanguage("system");
  }
  expect(ipc.invoke).toHaveBeenCalledWith("site_certs_website_save", { request: expect.objectContaining({ expectedRevision: "one", forceConfig: true }) });
});

it.each([false, true])("keeps the form on Nginx failure and offers to edit a site found on refresh (%s)", async (alreadySaved) => {
  const connection: ConnectionPayload = {
    host: "example.test", port: 22, username: "root", authType: "password", password: "",
    privateKey: "", autoLoadFileManager: false, installStarSshHelper: true, enableX11Forwarding: false, x11Display: "",
  };
  const form = {
    name: "example.test", domains: "example.test", type: "proxy",
    directTarget: "127.0.0.1:8080", httpEnabled: true, httpPort: 8080,
  };
  const existing = { ...testWebsite, name: form.name, domains: [form.domains], httpsPort: 8080, revision: "latest" };
  const nginxError = "start nginx: bind() failed (98: Address already in use)";
  let saved: unknown[] = [];
  let saveAttempts = 0;
  ipc.form.validateFields.mockResolvedValue(form);
  ipc.invoke.mockImplementation(async (command: string) => {
    switch (command) {
      case "site_certs_ca_list": return [];
      case "site_certs_cert_list": return [];
      case "site_certs_website_list": return saved;
      case "site_certs_website_save":
        if (saveAttempts++ === 0) throw nginxError;
        if (alreadySaved && saveAttempts === 2) throw "WEBSITE_ALREADY_EXISTS";
        return existing;
      case "site_certs_nginx_status": return { installed: true };
      default: return {};
    }
  });
  const render = () => hookDriver.render(() => SiteCertsPanel({ connection }));
  const settings = () => findElement(render(), WebsiteSettingsPage);
  const save = async () => (settings()?.onSave as () => Promise<unknown>)();
  (findElement(render(), SiteCertsSidebar)?.onSelect as (tool: string) => void)("websites");
  await Promise.resolve();
  (findElement(render(), WebsitesSection)?.onCreateWebsite as () => void)();
  await save();
  expect(settings()).toMatchObject({ editingWebsite: null, saveError: nginxError });
  expect(ipc.form.resetFields).not.toHaveBeenCalled();
  ipc.form.validateFields.mockResolvedValue({ ...form, httpPort: 8081 });
  saved = [existing];
  await save();
  if (alreadySaved) {
    expect(ipc.confirm).toHaveBeenCalledWith(expect.objectContaining({ okText: "编辑已有网站" }));
    expect(settings()?.editingWebsite).toBeNull();
    ipc.confirm.mock.calls[0][0].onOk();
    expect(settings()?.editingWebsite).toMatchObject({ name: existing.name, domains: existing.domains });
    expect(ipc.form.setFieldsValue).toHaveBeenCalledTimes(1);
    await save();
  }
  const saves = ipc.invoke.mock.calls.filter(([command]) => command === "site_certs_website_save");
  expect(saves[saves.length - 1][1].request).toMatchObject({
    httpPort: 8081, allowUpdate: alreadySaved, expectedRevision: alreadySaved ? existing.revision : undefined,
  });
  expect(settings()).toBeUndefined();
  const section = findElement(render(), WebsitesSection);
  expect(section?.websites).toMatchObject([{ name: existing.name, domains: existing.domains, httpsPort: existing.httpsPort }]);
  const [website] = section?.websites as unknown[];
  (section?.onConfigureWebsite as (record: unknown) => void)(website);
  expect(ipc.form.setFieldsValue).toHaveBeenLastCalledWith(expect.objectContaining({
    domains: existing.domains.join(", "), httpsPort: existing.httpsPort, httpsEnabled: true, httpEnabled: false,
  }));
});

function findElement(node: ReactNode, type: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = findElement(child, type);
      if (match) return match;
    }
  }
  if (!isValidElement<Record<string, unknown>>(node)) return;
  if (node.type === type) return node.props;
  return findElement(node.props.children as ReactNode, type);
}

it("loads the local CA while the remote helper is blocked", async () => {
  const ca = { id: "ca-one", commonName: "Local CA", fingerprintSha256: "fingerprint" };
  const request = Promise.resolve([ca]);
  ipc.invoke.mockReturnValue(request);
  const notice = <div>等待 helper</div>;
  const render = () => hookDriver.render(() => SiteCertsPanel({ remoteUnavailable: notice }));
  const sidebar = findElement(render(), SiteCertsSidebar);
  (sidebar?.onSelect as (tool: string) => void)("ca");

  await request;
  expect(ipc.invoke.mock.calls).toEqual([["site_certs_ca_list"]]);

  const tabs = findElement(render(), PanelTabs);
  const items = tabs?.items as { key: string; children: ReactNode }[];
  const localCa = items.find((item) => item.key === "local");
  expect(findElement(localCa?.children, CaSection)?.selectedCa).toBe(ca);
  expect(items.find((item) => item.key === "trust")?.children).toBe(notice);
});

it("opens the public certificate form with the connection host when the button forwards a click", async () => {
  const connection = { host: "web.example.test" } as ConnectionPayload;
  ipc.invoke.mockImplementation(async (command: string) =>
    command === "site_certs_nginx_status" ? { installed: false, running: false, ports: [] } : [],
  );
  const render = () => hookDriver.render(() => SiteCertsPanel({ connection }));
  (findElement(render(), SiteCertsSidebar)!.onSelect as (tool: string) => void)("certs");
  await vi.waitFor(() => expect(findElement(render(), SiteCertsSidebar)?.certCount).toBe(0));
  expect(findElement(render(), PublicCertModal)?.open).toBe(false);

  const onClick = findElement(render(), CertsSection)!.onOpenDirectPublicCert as (event: Event) => void;
  onClick(new Event("click"));

  expect(findElement(render(), PublicCertModal)?.open).toBe(true);
  expect(ipc.form.setFieldsValue).toHaveBeenCalledWith(expect.objectContaining({
    name: connection.host, domains: connection.host, ca: "letsencrypt", httpPort: 80,
  }));
  expect(ipc.form.validateFields).not.toHaveBeenCalled();
});

it("passes the selected CA to self-signed certificate issuance", async () => {
  const connection: ConnectionPayload = {
    host: "example.test", port: 22, username: "root", authType: "password", password: "",
    privateKey: "", autoLoadFileManager: false, installStarSshHelper: true, enableX11Forwarding: false, x11Display: "",
  };
  const cas = [
    { id: "first", commonName: "First CA", fingerprintSha256: "first-fingerprint" },
    { id: "second", commonName: "Second CA", fingerprintSha256: "second-fingerprint" },
  ];
  ipc.invoke.mockImplementation(async (command: string) => {
    if (command === "site_certs_ca_list") return cas;
    if (command === "site_certs_cert_list" || command === "site_certs_website_list") return [];
    return {};
  });
  ipc.form.validateFields.mockResolvedValue({ caId: "second", name: "example.test", hosts: "example.test" });
  const render = () => hookDriver.render(() => SiteCertsPanel({ connection }));
  (findElement(render(), SiteCertsSidebar)?.onSelect as (tool: string) => void)("certs");
  await vi.waitFor(() => expect(findElement(render(), CertsSection)?.hasLocalCa).toBe(true));
  (findElement(render(), CertsSection)?.onOpenSelfSignedCert as () => void)();
  const modal = findElement(render(), SelfSignedCertModal);
  expect(modal?.cas).toBe(cas);
  (modal?.onSave as () => void)();
  await vi.waitFor(() => expect(ipc.invoke).toHaveBeenCalledWith("site_certs_cert_issue", {
    request: { connection, name: "example.test", hosts: ["example.test"], caId: "second" },
  }));
});

it("shows the port owner after a failed reload and refreshes the live Nginx listeners", async () => {
  const connection = { host: "web.example.test" } as ConnectionPayload;
  const before = { installed: true, running: true, ports: [8080] };
  const warning = "端口 80 已被 nginx（PID 4321）占用";
  let failed = false;
  ipc.invoke.mockImplementation(async (command: string) => {
    if (command === "site_certs_nginx_status") return failed ? { ...before, listenerWarning: warning } : before;
    if (command === "site_certs_nginx_control") {
      failed = true;
      throw warning;
    }
    return [];
  });
  const render = () => hookDriver.render(() => SiteCertsPanel({ connection }));
  await vi.waitFor(() => expect(findElement(render(), NginxSection)?.status).toEqual(before));
  (findElement(render(), NginxSection)!.onControl as (action: string) => void)("reload");
  await vi.waitFor(() => expect(findElement(render(), NginxSection)?.status).toEqual({ ...before, listenerWarning: warning }));
  expect(findElement(render(), SiteCertsSidebar)?.hasListenerWarning).toBe(true);
  expect(ipc.message.error).toHaveBeenCalledWith(warning);
  expect(ipc.message.success).not.toHaveBeenCalled();
});

it("installs the chosen Nginx on the displayed target and keeps the dialog on failure", async () => {
  const connection = { host: "web.example.test" } as ConnectionPayload;
  const target = { platform: "linux-arm64", repository: "debian/trixie" };
  const status = { installed: true, target, version: "nginx/1.30.0", running: true, ports: [80] };
  const choice = { source: "mainline", version: "1.31.1", id: "nginx_1.31.1-1~trixie_arm64.deb" };
  let fail = true;
  ipc.invoke.mockImplementation(async (command: string) => {
    if (command === "site_certs_nginx_status") return status;
    if (command === "app_store_install") {
      if (fail) throw new Error("incompatible");
      return { ...status, version: "nginx/1.31.1", source: "mainline" };
    }
    return [];
  });
  const render = () => hookDriver.render(() => SiteCertsPanel({ connection }));
  await vi.waitFor(() => expect(findElement(render(), NginxSection)?.status).toEqual(status));
  (findElement(render(), NginxSection)!.onInstall as () => void)();
  expect(ipc.invoke).not.toHaveBeenCalledWith("app_store_install", expect.anything());
  const install = () => (findElement(render(), NginxInstaller)!.onInstall as (
    v: typeof choice,
  ) => Promise<void>)(choice);
  await expect(install()).rejects.toThrow("incompatible");
  expect(findElement(render(), NginxInstaller)).toMatchObject({ installer: { progress: undefined }, status });
  fail = false;
  await install();
  expect(ipc.invoke).toHaveBeenCalledWith("app_store_install", {
    connection, request: { app: "nginx", choice, target }, progress: expect.anything(),
  });
  expect(findElement(render(), NginxInstaller)).toBeUndefined();
  expect(findElement(render(), NginxSection)?.status).toMatchObject({ version: "nginx/1.31.1", source: "mainline" });
});
