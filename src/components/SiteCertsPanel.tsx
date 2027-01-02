import { listSeparator, localizeMessage, tr } from "../i18n";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import {
  App as AntApp,
  Form,
  Input,
} from "antd";
import {
  SiteCertsSidebar,
  SiteCertsToolbar,
  type SiteCertsSection,
} from "./SiteCertsNavigation";
import {
  CaSection,
  CertsSection,
  ExternalCertModal,
  NginxSection,
  PublicCertModal,
  SelfSignedCertModal,
  TrustSection,
  WebsiteSettingsPage,
  WebsitesSection,
  type ExternalCertFormValues,
  type NginxAction,
  type PublicCertFormValues,
  type SelfSignedCertFormValues,
  type WebsiteFormValues,
} from "./SiteCertsSections";
import type {
  CertificateAccount,
  CertificateSettings,
  ConnectionPayload,
  ManagedCertResult,
  ManualDnsChallenge,
  RemoteEditorAfterSave,
  RemoteFileEntry,
  SiteCertsCa,
  SiteCertsCertIssueResult,
  SiteCertsCertRecord,
  SiteCertsCertRemoteStatus,
  SiteCertsNginxStatus,
  NginxChoice,
  SiteCertsTrustResult,
  SiteCertsIssueProgressEvent,
  SiteCertsIssueStep,
  SiteCertsWebsiteRecord,
} from "../types";
import {
  applyCertIssueProgress,
  canRenewCert,
  createPublicCertIssueSteps,
  sanitizeCertIssueError,
  defaultCertDir,
  defaultNameFromHost,
  sanitizeCertName,
  sanitizeWebsiteName,
  splitCommaList,
} from "../utils/siteCerts";
import { NginxInstaller } from "./site-certs/NginxInstaller";
import { useAppInstaller } from "./InstallProgress";
import { CertificateAccounts } from "./site-certs/CertificateAccounts";
import { managedIssueOptions, publicCertDefaults } from "./site-certs/certRequest";
import { CertRecordModal, type AutoRenewFormValues } from "./site-certs/CertRecordModal";
import { PanelTabs } from "./PanelTabs";
import { withWebsiteUrl } from "../utils/siteWebsites";
import { usePanelData } from "../hooks/usePanelData";
import { PanelData } from "./PanelData";
import type { NginxRequest, StoreProxy } from "./app-store/store";
import { useScopedModal } from "../utils/tabScopedModal";

type SiteCertsPanelProps = {
  nginxRequest?: NginxRequest;
  onNginxRequestHandled?: () => void;
  connection?: ConnectionPayload;
  remoteUnavailable?: ReactNode;
  onOpenRemoteFile?: (
    file: RemoteFileEntry,
    afterSave?: RemoteEditorAfterSave,
  ) => void;
  onOpenRemotePath?: (path: string) => void;
};

export function SiteCertsPanel({
  nginxRequest,
  onNginxRequestHandled,
  connection,
  remoteUnavailable,
  onOpenRemoteFile,
  onOpenRemotePath,
}: SiteCertsPanelProps) {
  const { message } = AntApp.useApp();
  const modal = useScopedModal();
  const [selfSignedCertForm] = Form.useForm<SelfSignedCertFormValues>();
  const [publicCertForm] = Form.useForm<PublicCertFormValues>();
  const [externalCertForm] = Form.useForm<ExternalCertFormValues>();
  const [websiteForm] = Form.useForm<WebsiteFormValues>();
  const [certRemoteStatuses, setCertRemoteStatuses] = useState<
    Record<string, SiteCertsCertRemoteStatus>
  >({});
  const [action, setAction] = useState<string | null>(null);
  const [installerOpen, setInstallerOpen] = useState(false);
  const [activeTool, setActiveTool] = useState<SiteCertsSection>("nginx");
  const [activeCaTab, setActiveCaTab] = useState("local");
  const [selectedCaId, setSelectedCaId] = useState<string>();
  const isTrustTabActive = activeTool === "ca" && activeCaTab === "trust";
  const [websiteSettings, setWebsiteSettings] = useState<SiteCertsWebsiteRecord | "create" | null>(null);
  const [websiteSaveError, setWebsiteSaveError] = useState<{ message: () => string } | null>(null);
  const editingWebsite = websiteSettings === "create" ? null : websiteSettings;
  const [accountKind, setAccountKind] = useState<CertificateAccount["kind"] | null>(null);
  const [manual, setManual] = useState<ManualDnsChallenge | null>(null);
  const [publicCertModalOpen, setPublicCertModalOpen] = useState(false);
  const [selfSignedCertModalOpen, setSelfSignedCertModalOpen] =
    useState(false);
  const [externalCertModalOpen, setExternalCertModalOpen] = useState(false);
  const [publicCertIssueSteps, setPublicCertIssueSteps] = useState<
    SiteCertsIssueStep[]
  >([]);
  const [publicCertIssueError, setPublicCertIssueError] = useState<string | null>(
    null,
  );
  const [publicCertCancelling, setPublicCertCancelling] = useState(false);
  const publicCertTaskIdRef = useRef<string | null>(null);
  const [certDialog, setCertDialog] = useState<{
    id: string;
    mode: "manage" | "delete";
  } | null>(null);
  const canUseSiteCerts = Boolean(connection);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<SiteCertsIssueProgressEvent>("site-certs-progress", (event) => {
      if (disposed || event.payload.taskId !== publicCertTaskIdRef.current) {
        return;
      }
      setPublicCertIssueSteps((current) =>
        applyCertIssueProgress(current, event.payload),
      );
      setPublicCertIssueError(null);
    }).then((unsubscribe) => {
      if (disposed) {
        unsubscribe();
        return;
      }
      unlisten = unsubscribe;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const readCa = useCallback(() => invoke<SiteCertsCa[]>("site_certs_ca_list"), []);
  const readNginx = useCallback(() =>
    invoke<SiteCertsNginxStatus>("site_certs_nginx_status", { request: { connection } }),
  [connection]);
  const readCertificates = useCallback(() =>
    invoke<SiteCertsCertRecord[]>("site_certs_cert_list", { request: { connection } }),
  [connection]);
  const readAccounts = useCallback(() =>
    invoke<CertificateAccount[]>("site_certs_accounts", { connection, action: "list" }),
  [connection]);
  const accounts = usePanelData(connection, readAccounts, { auto: activeTool === "certs" });
  const readWebsites = useCallback(async () =>
    (await invoke<SiteCertsWebsiteRecord[]>("site_certs_website_list", { request: { connection } }))
      .map(withWebsiteUrl),
  [connection]);
  const ca = usePanelData("local-ca", readCa);
  const nginx = usePanelData(connection, readNginx);
  const installer = useAppInstaller();
  const certs = usePanelData(connection, readCertificates);
  const websiteList = usePanelData(connection, readWebsites);
  const cas = ca.data ?? [];
  const selectedCa = cas.find((item) => item.id === selectedCaId) ?? cas[0];
  const caId = selectedCa?.id;
  const readTrust = useCallback(() =>
    invoke<SiteCertsTrustResult>("site_certs_trust_check", { request: { connection, caId } }),
  [connection, caId]);
  const trustScope = useMemo(
    () => connection && caId ? { connection, caId } : undefined,
    [caId, connection],
  );
  const trust = usePanelData(trustScope, readTrust, { auto: isTrustTabActive });

  const { refresh: loadCas } = ca;
  const { refresh: loadStatus, setData: setStatus } = nginx;
  useEffect(() => {
    if (!nginxRequest || (nginxRequest.proxy && !connection)) return;
    onNginxRequestHandled?.();
    if (websiteSettings) {
      message.warning(tr("请先保存或退出当前网站设置，再打开 Nginx 管理。"));
      return;
    }
    if (nginxRequest.proxy) {
      setActiveTool("websites");
      openCreateWebsiteSettings(nginxRequest.proxy);
      return;
    }
    setActiveTool("nginx");
    setInstallerOpen(nginxRequest.install);
    void loadStatus();
  }, [nginxRequest, onNginxRequestHandled, loadStatus, message, websiteSettings, connection]);
  const { refresh: loadCertRecords, setData: setCertRecords } = certs;
  const { refresh: loadWebsites, setData: setWebsites } = websiteList;
  const { setData: setTrustStatus } = trust;
  const status = nginx.data ?? null;
  const certRecords = certs.data ?? [];
  const websites = websiteList.data ?? [];
  const dialogCert = certRecords.find((record) => record.id === certDialog?.id);

  const toolState = {
    nginx,
    ca: isTrustTabActive && selectedCa ? trust : ca,
    certs,
    websites: websiteList,
  }[activeTool];
  const localCaActive = activeTool === "ca" && !isTrustTabActive;
  const refreshing = toolState.loading || (activeTool === "websites" && nginx.loading);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen("local-cas-changed", () => { if (!disposed) void loadCas(); }).then((unsubscribe) => {
      if (disposed) unsubscribe();
      else unlisten = unsubscribe;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [loadCas]);

  function refreshActiveTool() {
    if (activeTool === "websites") return Promise.all([loadWebsites(), loadStatus()]);
    if (activeTool === "certs") return Promise.all([loadCertRecords(), loadWebsites(), accounts.refresh()]);
    return toolState.refresh();
  }

  useEffect(() => {
    if (connection) return;
    setInstallerOpen(false);
    setCertRemoteStatuses({});
    setAccountKind(null);
    setManual(null);
    setCertDialog(null);
    setWebsiteSettings(null);
    setPublicCertModalOpen(false);
    setSelfSignedCertModalOpen(false);
    setExternalCertModalOpen(false);
  }, [connection]);

  async function installNginx(choice: NginxChoice) {
    if (!connection || !nginx.data) return;
    setAction("install");
    try {
      const result = await installer.install<SiteCertsNginxStatus>(connection, {
        app: "nginx", choice, target: nginx.data.target,
      });
      setStatus(result);
      setInstallerOpen(false);
      message.success(result.running ? tr("Nginx {0} 已安装并启动", choice.version) : tr("Nginx {0} 已安装", choice.version));
    } finally {
      setAction(null);
    }
  }

  async function controlNginx(nextAction: NginxAction) {
    if (!connection) {
      return;
    }

    const run = async () => {
      setAction(nextAction);
      try {
        const result = await invoke<SiteCertsNginxStatus>(
          "site_certs_nginx_control",
          {
            request: { connection, action: nextAction },
          },
        );
        setStatus(result);
        message.success(formatActionSuccess(nextAction));
      } catch (error) {
        message.error(localizeMessage(String(error)));
        void loadStatus();
      } finally {
        setAction(null);
      }
    };

    if (nextAction !== "uninstall") {
      await run();
      return;
    }

    modal.confirm({
      title: tr("删除远端 nginx？"),
      content: tr("将删除 star-ssh 安装在远端用户目录下的 nginx 文件与配置，并取消开机启动。"),
      okText: tr("删除"),
      okButtonProps: { danger: true },
      cancelText: tr("取消"),
      onOk: run,
    });
  }

  async function generateCa() {
    const run = async (commonName: string) => {
      setAction("generate-ca");
      try {
        const result = await invoke<SiteCertsCa>("site_certs_ca_generate", {
          request: { commonName },
        });
        setSelectedCaId(result.id);
        await loadCas();
        message.success(tr("CA 已生成"));
      } catch (error) {
        message.error(localizeMessage(String(error)));
      } finally {
        setAction(null);
      }
    };

    let commonName = cas.length ? "" : "star-ssh local CA";
    let submittedByEnter = false;
    const confirmInstance = modal.confirm({
      title: tr("生成本地 CA"),
      content: (
        <div>
          <Input
            defaultValue={commonName}
            placeholder={tr("CA 名称")}
            onPressEnter={() => {
              submittedByEnter = true;
              confirmInstance?.destroy();
              void run(commonName);
            }}
            onChange={(event) => {
              commonName = event.target.value;
            }}
          />
        </div>
      ),
      okText: tr("生成"),
      cancelText: tr("取消"),
    });
    const confirmed = await confirmInstance;
    if (confirmed && !submittedByEnter) {
      await run(commonName);
    }
  }

  async function exportCaCert() {
    if (!selectedCa) return;
    const targetPath = await save({
      defaultPath: `${sanitizeCertName(selectedCa.commonName) || "star-ssh-ca"}.crt`,
      filters: [{ name: "Certificate", extensions: ["crt", "pem", "cer"] }],
    });
    if (!targetPath) {
      return;
    }
    try {
      await invoke("site_certs_ca_export_cert", {
        request: { targetPath, caId: selectedCa.id },
      });
      message.success(tr("CA 证书已导出"));
    } catch (error) {
      message.error(localizeMessage(String(error)));
    }
  }

  async function importCa() {
    const certPath = await open({
      multiple: false,
      directory: false,
      title: tr("选择 CA 证书"),
      filters: [{ name: "Certificate", extensions: ["crt", "pem", "cer"] }],
    });
    if (typeof certPath !== "string") {
      return;
    }
    const keyPath = await open({
      multiple: false,
      directory: false,
      title: tr("选择 CA 私钥"),
      filters: [{ name: "Private Key", extensions: ["key", "pem"] }],
    });
    if (typeof keyPath !== "string") {
      return;
    }
    setAction("import-ca");
    try {
      const result = await invoke<SiteCertsCa>("site_certs_ca_import", {
        request: { certPath, keyPath },
      });
      setSelectedCaId(result.id);
      await loadCas();
      message.success(tr("CA 已导入"));
    } catch (error) {
      message.error(localizeMessage(String(error)));
    } finally {
      setAction(null);
    }
  }

  async function issueCertificate() {
    if (!connection) {
      return;
    }
    const values = await selfSignedCertForm.validateFields().catch(() => null);
    if (!values) return;
    const name = values.name.trim();
    if (!(await confirmDuplicateCertName(name))) {
      return;
    }
    if (!validateCertPathAvailable(name, defaultCertDir(connection, name))) {
      return;
    }
    const hosts = splitCommaList(values.hosts);
    setAction("issue-cert");
    try {
      const result = await invoke<SiteCertsCertIssueResult>(
        "site_certs_cert_issue",
        {
          request: { connection, name, hosts, caId: values.caId },
        },
      );
      clearCertRemoteStatus(result.id);
      await loadCertRecords();
      setSelfSignedCertModalOpen(false);
      message.success(tr("证书已签发并上传到远端"));
    } catch (error) {
      message.error(localizeMessage(String(error)));
    } finally {
      setAction(null);
    }
  }

  async function saveExternalCertificate() {
    if (!connection) {
      return;
    }
    const values = await externalCertForm.validateFields();
    const name = values.name.trim();
    if (!(await confirmDuplicateCertName(name, false))) {
      return;
    }
    setAction("save-external-cert");
    try {
      await invoke<SiteCertsCertRecord>("site_certs_cert_external_save", {
        request: {
          connection,
          name,
          certPath: values.certPath.trim(),
          keyPath: values.keyPath.trim(),
        },
      });
      await loadCertRecords();
      setExternalCertModalOpen(false);
      message.success(tr("外部证书已添加；证书文件仍由外部服务管理"));
    } catch (error) {
      message.error(formatExternalCertError(String(error)));
    } finally {
      setAction(null);
    }
  }

  async function reissueCertificate(record: SiteCertsCertRecord) {
    if (!connection) {
      return;
    }
    setAction(`issue-cert:${record.id}`);
    try {
      await invoke(
        "site_certs_cert_issue",
        {
          request: { connection, name: record.name, hosts: record.hosts, previousCaCertPath: record.caCertPath },
        },
      );
      clearCertRemoteStatus(record.id);
      await loadCertRecords();
      message.success(tr("证书已重新签发"));
    } catch (error) {
      message.error(localizeMessage(String(error)));
    } finally {
      setAction(null);
    }
  }

  async function confirmDeployment(settings: CertificateSettings | null | undefined, autoRenew: boolean, onlyRenew = false) {
    if (!settings || (!settings.directories?.length && !settings.script?.trim())) return true;
    return modal.confirm({
      title: tr("确认签发后的部署操作"),
      width: 560,
      content: (
        <div>
          {onlyRenew ? tr("续期成功后将在 {0} 上执行以下操作。", connection?.host ?? "") : tr("证书签发成功后将在 {0} 上执行以下操作。", connection?.host ?? "")}
          {autoRenew && tr("服务器上的 root 定时任务会在每次自动续期后重复执行。")}
          {!!settings.directories?.length && (
            <>
              <div>{tr("覆盖以下目录中的 fullchain.pem 和 privkey.pem")}</div>
              <pre className="site-certs-deploy-preview">{settings.directories.join("\n")}</pre>
            </>
          )}
          {settings.script?.trim() && (
            <>
              <div>{tr("以远端用户权限执行脚本")}</div>
              <pre className="site-certs-deploy-preview">{settings.script}</pre>
            </>
          )}
        </div>
      ),
      okText: onlyRenew ? tr("确认开启") : tr("确认部署"),
      cancelText: tr("返回修改"),
    });
  }

  async function issueDirectPublicCertificate(renewal = false) {
    if (!connection || publicCertTaskIdRef.current) {
      return;
    }
    const values = await publicCertForm.validateFields().catch(() => null);
    if (!values) return;
    const options = managedIssueOptions(values, manual?.orderId);
    const { name, settings } = options;
    if (!manual && !(await confirmDuplicateCertName(name))) return;
    if (!validateCertPathAvailable(name, defaultCertDir(connection, name))) return;
    if (!manual && !(await confirmDeployment(settings, options.autoRenewEnabled))) return;
    if (publicCertTaskIdRef.current) return;
    const taskId = crypto.randomUUID();
    publicCertTaskIdRef.current = taskId;
    setPublicCertIssueError(null);
    setPublicCertCancelling(false);
    setPublicCertIssueSteps(createPublicCertIssueSteps(settings.method, options.autoRenewEnabled));
    setAction("issue-public-cert:direct");
    try {
      const result = await invoke<ManagedCertResult>(
        "site_certs_cert_issue_public_direct",
        { request: { connection, options, taskId } },
      );
      if (publicCertTaskIdRef.current !== taskId) return;
      if (result.manual) {
        setManual(result.manual);
        setPublicCertIssueSteps([]);
        return;
      }
      setManual(null);
      setPublicCertIssueSteps((current) =>
        applyCertIssueProgress(current, { step: "done", title: "" }, "done"),
      );
      clearCertRemoteStatus(result.id);
      await Promise.all([loadCertRecords(), loadStatus()]);
      if (!renewal) setPublicCertModalOpen(false);
      const cleanup = manual ? tr("，可删除本次添加的 TXT 记录") : "";
      if (result.warning) message.warning(tr("证书已签发{0}。{1}", cleanup, localizeMessage(result.warning)), 10);
      else message.success((renewal ? tr("证书已续期") : tr("证书已签发")) + cleanup);
      if (renewal) setCertDialog(null);
    } catch (error) {
      if (publicCertTaskIdRef.current !== taskId) {
        return;
      }
      const text = sanitizeCertIssueError(String(error));
      const cancelled = text.toLowerCase().includes("cancelled");
      if (cancelled) {
        message.info(renewal ? tr("已取消续期") : tr("已取消申请"));
        if (!renewal) setPublicCertModalOpen(false);
      } else {
        setPublicCertIssueSteps((current) => {
          const currentStep =
            current.find((item) => item.status === "running") ??
            current.find((item) => item.status === "pending");
          if (!currentStep) {
            return current;
          }
          return applyCertIssueProgress(
            current,
            { step: currentStep.step, title: "", detail: text },
            "error",
          );
        });
        setPublicCertIssueError(text);
        message.error(localizeMessage(text));
        if (settings.method === "http") void loadStatus();
      }
    } finally {
      if (publicCertTaskIdRef.current === taskId) {
        publicCertTaskIdRef.current = null;
        setAction(null);
        setPublicCertCancelling(false);
      }
    }
  }

  async function cancelPublicCertificateIssue(renewal = false) {
    const taskId = publicCertTaskIdRef.current;
    publicCertTaskIdRef.current = null;
    setPublicCertCancelling(true);
    if (taskId) {
      try {
        await invoke("site_certs_issue_cancel", { taskId });
      } catch {
        // Closing the dialog is enough; the in-flight issue call is ignored.
      }
    }
    setAction(null);
    if (renewal) {
      setPublicCertIssueSteps([]);
      setPublicCertIssueError(null);
      setPublicCertCancelling(false);
    } else {
      setPublicCertModalOpen(false);
    }
  }

  function fillCertForm(record: SiteCertsCertRecord) {
    selfSignedCertForm.setFieldsValue({
      name: record.name,
      hosts: record.hosts.join(", "),
      caId,
    });
    setSelfSignedCertModalOpen(true);
  }

  async function confirmDuplicateCertName(name: string, overwritesFiles = true) {
    const duplicate = certRecords.find(
      (record) =>
        record.name === name &&
        record.connectionHost === connection?.host &&
        record.connectionPort === connection?.port &&
        record.connectionUsername === connection?.username,
    );
    if (!duplicate) {
      return true;
    }
    return modal.confirm({
      title: tr("证书名称已存在"),
      content: overwritesFiles
        ? tr("继续会覆盖同名证书记录及其远端证书文件。通常这用于续期或重新签发。")
        : tr("继续只会覆盖同名证书记录，改为引用本次填写的外部证书路径；不会修改或删除任何证书文件。"),
      okText: tr("确认覆盖"),
      cancelText: tr("取消"),
      okButtonProps: { danger: true },
    });
  }

  function validateCertPathAvailable(name: string, certDir: string) {
    const conflict = certRecords.find(
      (record) =>
        record.certDir === certDir &&
        record.name !== name &&
        record.connectionHost === connection?.host &&
        record.connectionPort === connection?.port &&
        record.connectionUsername === connection?.username,
    );
    if (!conflict) {
      return true;
    }
    message.error(
      tr("证书目录已被 {0} 使用。请更换证书名称，避免覆盖远端证书文件。", conflict.name),
    );
    return false;
  }

  async function deleteCertificate(record: SiteCertsCertRecord, files: boolean) {
    if (!connection) return;
    setAction(`delete-cert:${record.id}`);
    try {
      await invoke(files ? "site_certs_cert_delete_remote" : "site_certs_cert_delete_record", {
        request: { connection, record },
      });
      setCertDialog(null);
      setCertRecords((records) => records.filter((item) => item.id !== record.id));
      clearCertRemoteStatus(record.id);
      await loadCertRecords();
      message.success(files ? tr("远端证书文件和证书记录已删除") : tr("证书记录已删除"));
    } catch (error) {
      message.error(localizeMessage(String(error)));
    } finally {
      setAction(null);
    }
  }

  function clearCertRemoteStatus(id: string) {
    setCertRemoteStatuses((items) => {
      const next = { ...items };
      delete next[id];
      return next;
    });
  }

  async function checkCertRemoteStatus(record: SiteCertsCertRecord) {
    if (!connection) {
      return;
    }
    setAction(`check-cert:${record.id}`);
    try {
      const result = await invoke<SiteCertsCertRemoteStatus>(
        "site_certs_cert_remote_status",
        {
          request: { connection, record },
        },
      );
      setCertRemoteStatuses((items) => ({ ...items, [record.id]: result }));
      message[result.ok ? "success" : "warning"](
        result.ok ? tr("远端证书文件正常") : tr("远端证书文件缺失"),
      );
    } catch (error) {
      message.error(localizeMessage(String(error)));
    } finally {
      setAction(null);
    }
  }

  async function saveAutoRenew(record: SiteCertsCertRecord, values: AutoRenewFormValues) {
    if (!connection) return false;
    if (values.enabled && !record.autoRenewEnabled && !(await confirmDeployment(record.settings, true, true))) return false;
    setAction(`auto-renew:${record.id}`);
    try {
      const updated = await invoke<SiteCertsCertRecord>("site_certs_cert_auto_renew_save", {
        request: {
          connection,
          record,
          enabled: values.enabled,
          renewBeforeDays: values.renewBeforeDays,
          httpPort: values.httpPort ?? 0,
          cloudflareToken: values.enabled ? values.cloudflareToken?.trim() : undefined,
        },
      });
      setCertRecords((records) => records.map((item) => item.id === record.id ? updated : item));
      publicCertForm.setFieldsValue({
        autoRenewEnabled: updated.autoRenewEnabled ?? false,
        renewBeforeDays: updated.renewBeforeDays || 30,
        httpPort: updated.renewalHttpPort || 80,
      });
      await loadCertRecords();
      message.success(tr("自动续期设置已保存"));
      return true;
    } catch (error) {
      message.error(localizeMessage(String(error)));
      return false;
    } finally {
      setAction(null);
    }
  }

  async function saveWebsite(forceConfig = false, expectedRevision = editingWebsite?.revision) {
    if (!connection) {
      return;
    }
    setWebsiteSaveError(null);
    let values;
    try {
      values = await websiteForm.validateFields();
    } catch (error) {
      return (error as { errorFields?: { name: (string | number)[] }[] } | null)?.errorFields?.[0]?.name;
    }
    const websiteName = sanitizeWebsiteName(values.name);
    if (!values.httpEnabled && !values.httpsEnabled) {
      message.warning(tr("请至少开启一个 HTTP 或 HTTPS 入口"));
      return;
    }
    const cert = values.httpsEnabled
      ? certRecords.find((record) => record.id === values.certId)
      : undefined;
    if (values.httpsEnabled && !cert) {
      message.warning(tr("请选择证书"));
      return;
    }
    const backendMode = values.type === "static" ? undefined : values.backendMode ?? "direct";
    const target = backendMode === "upstream" ? values.upstreamName
      : backendMode === "docker" ? values.dockerTarget : values.directTarget;
    setAction("save-website");
    try {
      await invoke("site_certs_website_save", {
        request: {
          connection,
          name: websiteName,
          domains: parseWebsiteDomains(values.domains),
          type: values.type ?? "proxy",
          backendMode,
          backendProtocol: backendMode ? values.backendProtocol ?? "http" : undefined,
          target: backendMode ? target?.trim() ?? "" : "",
          dockerNetwork: backendMode === "docker" ? values.dockerNetwork?.trim() : undefined,
          staticRoot: values.staticRoot?.trim() ?? "",
          httpEnabled: values.httpEnabled,
          httpPort: values.httpPort,
          httpsEnabled: values.httpsEnabled,
          httpsPort: values.httpsPort ?? 0,
          nginxOptions: values.nginxOptions ?? {},
          certDir: cert?.certDir ?? "",
          certPath: cert?.certPath ?? "",
          keyPath: cert?.keyPath ?? "",
          forceConfig,
          allowUpdate: Boolean(editingWebsite),
          expectedRevision,
        },
      });
      await Promise.all([loadWebsites(), loadStatus()]);
      message.success(tr("网站配置已保存"));
      closeWebsiteSettings();
    } catch (error) {
      if (!editingWebsite && String(error).includes("WEBSITE_ALREADY_EXISTS")) {
        await showExistingWebsite(websiteName);
        return;
      }
      if (editingWebsite && (String(error).includes("网站配置已更新") || String(error).includes("WEBSITE_NOT_FOUND"))) {
        await loadWebsites();
      }
      if (!forceConfig && String(error).includes("CONFIG_MODIFIED")) {
        modal.confirm({
          title: tr("配置文件已被手动修改"),
          content:
            tr("远端 nginx 配置与上次由表单生成的内容不一致。继续保存会用当前表单重新生成配置，并覆盖手动编辑的内容。"),
          okText: tr("覆盖为表单配置"),
          cancelText: tr("取消"),
          onOk: () => saveWebsite(true, expectedRevision),
        });
        return;
      }
      if (isMissingWebsiteCertificate(error)) {
        confirmWebsiteCertificateRepair(error, cert, forceConfig, expectedRevision);
        return;
      }
      setWebsiteSaveError({ message: () => localizeMessage(String(error)) });
    } finally {
      setAction(null);
    }
  }

  async function showExistingWebsite(name: string) {
    let records: SiteCertsWebsiteRecord[];
    try {
      records = await readWebsites();
      setWebsites(records);
    } catch (error) {
      setWebsiteSaveError({ message: () => tr("网站「{0}」已存在，读取网站列表失败。\n{1}", name, localizeMessage(String(error))) });
      return;
    }
    const existing = records.find((website) => website.name === name);
    if (!existing) {
      setWebsiteSaveError({ message: () => tr("最新的网站列表中未找到「{0}」，请重试保存。", name) });
      return;
    }
    modal.confirm({
      title: tr("同名网站已存在"),
      content: tr("网站「{0}」已同步到列表。可以保留当前表单，切换到这个网站继续编辑。", existing.name),
      okText: tr("编辑已有网站"),
      cancelText: tr("返回新建"),
      onOk: () => setWebsiteSettings(existing),
    });
  }

  function confirmWebsiteCertificateRepair(
    missing: MissingWebsiteCertificate,
    cert: SiteCertsCertRecord | undefined,
    forceConfig: boolean,
    expectedRevision: string | undefined,
  ) {
    const affectedWebsites = websites.filter((website) => website.httpsEnabled &&
      (website.certPath === missing.path || website.keyPath === missing.path));
    const canRepair = Boolean(affectedWebsites.length && cert?.certPath && cert.keyPath &&
      cert.certPath !== missing.path && cert.keyPath !== missing.path);
    modal.confirm({
      title: tr("Nginx 找不到{0}文件", missing.kind === "证书" ? tr("证书") : tr("私钥")),
      content: (
        <div>
          <p>{tr("文件「{0}」已缺失，引用它的 HTTPS 配置导致 Nginx 校验失败，网站尚未保存。", missing.path)}</p>
          {affectedWebsites.length > 0 && (
            <p>{tr("受影响的站点：")}{affectedWebsites.map((website) => website.name).join(listSeparator())}</p>
          )}
          {canRepair ? (
            <p>{tr("继续会为这些站点换绑当前选择的证书「{0}」，校验通过后再保存本次网站配置。", cert?.name ?? "")}</p>
          ) : (
            <p>{affectedWebsites.length ? tr("请选择另一张可用的证书后再试，或自行修正站点配置。") : tr("未能从网站记录中定位引用，请先修正对应的 Nginx 配置。")}</p>
          )}
        </div>
      ),
      cancelText: tr("取消，我自行修正"),
      okText: tr("继续，使用当前证书"),
      okButtonProps: { disabled: !canRepair },
      onOk: async () => {
        if (!canRepair || !cert || !connection) return;
        setAction("save-website");
        try {
          const result = await invoke<{ revisions: Record<string, string> }>("site_certs_website_repair_certificate", {
            request: {
              connection,
              websites: affectedWebsites.map((website) => website.name),
              expectedRevisions: Object.fromEntries(affectedWebsites.map((website) => [
                website.name, website.name === editingWebsite?.name ? expectedRevision : website.revision,
              ])),
              missingPath: missing.path,
              certDir: cert.certDir,
              certPath: cert.certPath,
              keyPath: cert.keyPath,
            },
          });
          const repairedRevision = editingWebsite && result.revisions[editingWebsite.name];
          if (editingWebsite && repairedRevision) {
            setWebsiteSettings({ ...editingWebsite, revision: repairedRevision });
          }
          await loadWebsites();
          await saveWebsite(forceConfig, repairedRevision || expectedRevision);
        } catch (error) {
          message.error(localizeMessage(String(error)));
        } finally {
          setAction(null);
        }
      },
    });
  }

  function closeWebsiteSettings() {
    websiteForm.resetFields();
    setWebsiteSaveError(null);
    setWebsiteSettings(null);
  }

  function openCreateWebsiteSettings(proxy?: StoreProxy) {
    setWebsiteSaveError(null);
    const domain = proxy ? proxy.domain : connection?.host || "";
    const name = defaultNameFromHost(domain);
    websiteForm.setFieldsValue({
      name,
      domains: domain,
      type: "proxy",
      backendMode: "direct",
      backendProtocol: "http",
      directTarget: proxy?.target ?? "127.0.0.1:3000",
      upstreamName: undefined,
      staticRoot: undefined,
      httpEnabled: false,
      httpPort: undefined,
      httpsEnabled: true,
      httpsPort: proxy?.httpsPort ?? 8443,
      nginxOptions: {},
      certId: undefined,
    });
    setWebsiteSettings("create");
  }

  function resetManual() {
    setManual(null);
    setPublicCertIssueSteps([]);
    setPublicCertIssueError(null);
    setPublicCertCancelling(false);
  }

  function openPublicCertModal() {
    publicCertForm.setFieldsValue(publicCertDefaults(connection?.host ?? ""));
    resetManual();
    setPublicCertModalOpen(true);
  }

  function openCertRecordModal(record: SiteCertsCertRecord) {
    setCertDialog({ id: record.id, mode: "manage" });
    if (!canRenewCert(record)) return;
    publicCertForm.setFieldsValue(publicCertDefaults("", record));
    resetManual();
  }

  function openSelfSignedCertModal() {
    const hosts = connection?.host || "";
    const name = defaultNameFromHost(hosts);
    selfSignedCertForm.setFieldsValue({
      name,
      hosts,
      caId,
    });
    setSelfSignedCertModalOpen(true);
  }

  function openExternalCertModal() {
    externalCertForm.setFieldsValue({
      name: "",
      certPath: "",
      keyPath: "",
    });
    setExternalCertModalOpen(true);
  }

  function openWebsiteConfiguration(website: SiteCertsWebsiteRecord) {
    setWebsiteSaveError(null);
    const cert = certRecords.find((record) =>
      record.certPath === website.certPath && record.keyPath === website.keyPath,
    );
    const { backendMode } = website;
    websiteForm.setFieldsValue({
      name: website.name,
      domains: website.domains.join(", "),
      type: website.type,
      backendMode,
      backendProtocol: website.backendProtocol,
      directTarget: backendMode === "direct" ? website.target : "",
      upstreamName: backendMode === "upstream" ? website.target : undefined,
      dockerTarget: backendMode === "docker" ? website.target : undefined,
      dockerNetwork: website.dockerNetwork,
      staticRoot: website.staticRoot,
      httpEnabled: website.httpEnabled,
      httpPort: website.httpPort,
      httpsEnabled: website.httpsEnabled,
      httpsPort: website.httpsPort,
      nginxOptions: website.nginxOptions,
      certId: cert?.id,
    });
    setWebsiteSettings(website);
  }

  async function deleteWebsite(website: SiteCertsWebsiteRecord) {
    if (!connection) {
      return;
    }
    const confirmed = await modal.confirm({
      title: tr("删除网站配置？"),
      content: tr("将删除远端 nginx 站点配置并重载 nginx，不会删除证书文件。"),
      okText: tr("删除"),
      cancelText: tr("取消"),
      okButtonProps: { danger: true },
    });
    if (!confirmed) {
      return;
    }
    setAction(`delete-website:${website.name}`);
    try {
      await invoke("site_certs_website_delete", {
        request: { connection, name: website.name },
      });
      await Promise.all([loadWebsites(), loadStatus()]);
      message.success(tr("网站配置已删除"));
    } catch (error) {
      message.error(localizeMessage(String(error)));
    } finally {
      setAction(null);
    }
  }

  function openWebsiteConfig(website: SiteCertsWebsiteRecord) {
    if (!onOpenRemoteFile) {
      message.error(tr("远程编辑器不可用"));
      return;
    }
    onOpenRemoteFile(remoteFileFromWebsite(website), async () => {
      if (!connection) {
        return;
      }
      await invoke<SiteCertsNginxStatus>("site_certs_nginx_control", {
        request: { connection, action: "validate-reload" },
      });
      await Promise.all([loadStatus(), loadWebsites()]);
    });
  }

  async function resetWebsiteConfig(website: SiteCertsWebsiteRecord) {
    if (!connection) {
      return;
    }
    setAction(`reset-website-config:${website.name}`);
    try {
      const result = await invoke<{ revision: string }>("site_certs_website_config_reset", {
        request: { connection, name: website.name, expectedRevision: website.revision },
      });
      setWebsiteSettings({ ...website, revision: result.revision });
      await Promise.all([loadWebsites(), loadStatus()]);
      message.success(tr("配置已重置并重载"));
    } catch (error) {
      message.error(localizeMessage(String(error)));
    } finally {
      setAction(null);
    }
  }

  async function installTrust() {
    if (!connection || !caId) {
      return;
    }
    setAction("install-trust");
    try {
      const result = await invoke<SiteCertsTrustResult>("site_certs_trust_install", {
        request: { connection, caId },
      });
      setTrustStatus(result);
      message.success(tr("远端已安装当前 CA"));
    } catch (error) {
      message.error(localizeMessage(String(error)));
    } finally {
      setAction(null);
    }
  }

  async function checkTrust() {
    if (!connection || !caId) {
      return;
    }
    setAction("check-trust");
    try {
      const result = await invoke<SiteCertsTrustResult>("site_certs_trust_check", {
        request: { connection, caId },
      });
      setTrustStatus(result);
      message[result.trusted ? "success" : "warning"](
        result.trusted ? tr("远端已信任当前 CA") : tr("远端尚未信任当前 CA"),
      );
    } catch (error) {
      message.error(localizeMessage(String(error)));
    } finally {
      setAction(null);
    }
  }

  const installed = Boolean(status?.installed);
  const running = Boolean(status?.running);

  const publicCertFormProps = {
    form: publicCertForm,
    manual,
    accounts: accounts.data ?? [],
    websites,
    onManageAccounts: setAccountKind,
    certRecords,
    connection,
    saving: action === "issue-public-cert:direct",
    steps: publicCertIssueSteps,
    error: publicCertIssueError,
  };
  const publicCertActions = {
    form: publicCertForm,
    manual,
    onBack: resetManual,
    saving: publicCertFormProps.saving,
    cancelling: publicCertCancelling,
    onSave: () => void issueDirectPublicCertificate(),
    onCancel: () => void cancelPublicCertificateIssue(),
  };

  if (websiteSettings && canUseSiteCerts) {
    return (
      <WebsiteSettingsPage
        form={websiteForm}
        connection={connection}
        certRecords={certRecords}
        editingWebsite={editingWebsite}
        saving={action === "save-website"}
        saveError={websiteSaveError?.message() ?? null}
        resetting={action === `reset-website-config:${editingWebsite?.name}`}
        onSave={() => saveWebsite()}
        onOpenConfig={openWebsiteConfig}
        onOpenStaticRoot={onOpenRemotePath && ((path) => {
          closeWebsiteSettings();
          onOpenRemotePath(path);
        })}
        onResetConfig={(website) => void resetWebsiteConfig(website)}
        onBack={closeWebsiteSettings}
      />
    );
  }

  return (
    <>
      <div className="workspace-panel workspace-panel-framed site-certs-panel">
        <SiteCertsSidebar
          activeTool={activeTool}
          canUseSiteCerts={canUseSiteCerts}
          hasNginxStatus={Boolean(status)}
          hasListenerWarning={Boolean(status?.listenerWarning)}
          running={running}
          installed={installed}
          certCount={certs.data?.length}
          websiteCount={websiteList.data?.length}
          onSelect={setActiveTool}
        />

        <div className="site-certs-content">
          <SiteCertsToolbar
            activeTool={activeTool}
            loading={refreshing}
            onRefresh={localCaActive || connection ? () => void refreshActiveTool() : undefined}
          />

          {activeTool === "ca" && (
            <PanelTabs
              insetHeader
              activeKey={activeCaTab}
              onChange={setActiveCaTab}
              items={[
                {
                  key: "local",
                  label: tr("本地 CA"),
                  children: (
                    <PanelData state={ca} label={tr("正在读取本地 CA")}>
                      <CaSection
                        cas={cas}
                        selectedCa={selectedCa}
                        onSelectCa={setSelectedCaId}
                        action={action}
                        onGenerateCa={() => void generateCa()}
                        onRefresh={() => void loadCas()}
                        onExportCa={() => void exportCaCert()}
                        onImportCa={() => void importCa()}
                      />
                    </PanelData>
                  ),
                },
                {
                  key: "trust",
                  label: tr("远端信任"),
                  children: remoteUnavailable ?? (
                    <PanelData state={ca} label={tr("正在读取本地 CA")} empty={!selectedCa ? tr("请先生成本地 CA") : undefined}>
                      {selectedCa && (
                        <TrustSection
                          cas={cas}
                          selectedCa={selectedCa}
                          onSelectCa={setSelectedCaId}
                          trust={trust}
                          action={action}
                          onCheckTrust={() => void checkTrust()}
                          onInstallTrust={() => void installTrust()}
                        />
                      )}
                    </PanelData>
                  ),
                },
              ]}
            />
          )}

          {activeTool === "websites" && (remoteUnavailable ?? (
            <PanelData state={nginx} label={tr("正在读取 Nginx 状态")} empty={status?.installed === false ? tr("请先安装 nginx") : undefined}>
              <PanelData state={websiteList} label={tr("正在读取网站列表")} layout="table">
                <WebsitesSection
                  status={status}
                  websites={websites}
                  action={action}
                  onReloadNginx={() => void controlNginx("reload")}
                  onCreateWebsite={() => openCreateWebsiteSettings()}
                  onRefreshWebsites={() => void loadWebsites()}
                  onConfigureWebsite={openWebsiteConfiguration}
                  onDeleteWebsite={(website) => void deleteWebsite(website)}
                />
              </PanelData>
            </PanelData>
          ))}

          {activeTool === "certs" && (remoteUnavailable ?? (
            <PanelData state={certs} label={tr("正在读取证书列表")} layout="table">
              <CertsSection
                hasLocalCa={Boolean(selectedCa)}
                certRecords={certRecords}
                certRemoteStatuses={certRemoteStatuses}
                action={action}
                onManageAccounts={() => setAccountKind("dns")}
                onOpenDirectPublicCert={openPublicCertModal}
                onOpenSelfSignedCert={openSelfSignedCertModal}
                onOpenExternalCert={openExternalCertModal}
                onManageCert={openCertRecordModal}
                onRefreshCerts={() =>
                  void Promise.all([loadCertRecords(), loadWebsites(), accounts.refresh()])
                }
                onDeleteRecord={(record) => setCertDialog({ id: record.id, mode: "delete" })}
              />
            </PanelData>
          ))}

          {activeTool === "nginx" && (remoteUnavailable ?? (
            <PanelData state={nginx} label={tr("正在读取 Nginx 状态")}>
              <NginxSection
                status={status}
                installed={installed}
                running={running}
                action={action}
                onInstall={() => setInstallerOpen(true)}
                onControl={(nextAction) => void controlNginx(nextAction)}
              />
            </PanelData>
          ))}
        </div>
      </div>

      {installerOpen && status && connection && (
        <NginxInstaller
          key={JSON.stringify([connection.host, connection.port, connection.username, status.target])}
          status={status}
          installer={installer}
          onInstall={installNginx}
          onClose={() => setInstallerOpen(false)}
        />
      )}

      <PublicCertModal
        {...publicCertFormProps}
        {...publicCertActions}
        open={publicCertModalOpen}
        afterClose={() => {
          publicCertForm.resetFields();
          resetManual();
        }}
      />
      <SelfSignedCertModal
        open={selfSignedCertModalOpen}
        form={selfSignedCertForm}
        connection={connection}
        cas={cas}
        saving={action === "issue-cert"}
        onSave={() => void issueCertificate()}
        onCancel={() => setSelfSignedCertModalOpen(false)}
      />
      <ExternalCertModal
        open={externalCertModalOpen}
        form={externalCertForm}
        connection={connection}
        saving={action === "save-external-cert"}
        onSave={() => void saveExternalCertificate()}
        onCancel={() => setExternalCertModalOpen(false)}
      />
      {certDialog && dialogCert && (
        <CertRecordModal
          key={`${certDialog.mode}:${dialogCert.id}`}
          mode={certDialog.mode}
          record={dialogCert}
          status={certRemoteStatuses[dialogCert.id]}
          action={action}
          connection={connection}
          renewalForm={publicCertFormProps}
          renewalActions={{
            ...publicCertActions,
            onSave: () => void issueDirectPublicCertificate(true),
            onCancel: () => void cancelPublicCertificateIssue(true),
          }}
          onClose={() => { setCertDialog(null); resetManual(); }}
          onCheck={() => void checkCertRemoteStatus(dialogCert)}
          onDelete={(files) => void deleteCertificate(dialogCert, files)}
          onSaveAutoRenew={(values) => saveAutoRenew(dialogCert, values)}
          onFillCertForm={() => {
            setCertDialog(null);
            fillCertForm(dialogCert);
          }}
          onReissue={() => void reissueCertificate(dialogCert)}
        />
      )}
      {accountKind && connection && (
        <CertificateAccounts
          connection={connection}
          initialKind={accountKind}
          ca={publicCertModalOpen || dialogCert ? publicCertForm.getFieldValue("ca") : undefined}
          accounts={accounts.data ?? []}
          loading={accounts.loading}
          error={accounts.error}
          onRefresh={() => void accounts.refresh()}
          onChange={accounts.setData}
          onSelect={publicCertModalOpen || dialogCert ? (account) => {
            publicCertForm.setFieldValue(account.kind === "dns" ? "dnsAccountId" : "acmeAccountId", account.id);
            setAccountKind(null);
          } : undefined}
          onClose={() => setAccountKind(null)}
        />
      )}
    </>
  );
}

function remoteFileFromWebsite(website: SiteCertsWebsiteRecord): RemoteFileEntry {
  const name =
    website.configPath.split("/").filter(Boolean).pop() || website.name;
  return {
    name,
    path: website.configPath,
    kind: "file",
    size: 0,
    permissions: "-rw-------",
  };
}

function parseWebsiteDomains(value: string) {
  return splitCommaList(value);
}

type MissingWebsiteCertificate = { kind: "证书" | "私钥"; path: string };

function isMissingWebsiteCertificate(error: unknown): error is MissingWebsiteCertificate {
  return typeof error === "object" && error !== null &&
    "kind" in error && (error.kind === "证书" || error.kind === "私钥") &&
    "path" in error && typeof error.path === "string";
}

function formatExternalCertError(error: string) {
  const helperFailure = error.match(
    /^star-ssh-helper failed: status=.*?; stderr=(.*); stdout=/,
  );
  const detail = (helperFailure?.[1] ?? error).trim();
  if (
    /does not exist|permission denied|directory|parse certificate/i.test(detail)
  ) {
    return tr("无法添加外部证书：{0}。请确认路径在远端存在，且当前 SSH 用户可以读取证书和私钥。", detail);
  }
  return localizeMessage(error);
}

function formatActionSuccess(action: NginxAction) {
  switch (action) {
    case "start":
      return tr("nginx 已启动");
    case "stop":
      return tr("nginx 已停止");
    case "restart":
      return tr("nginx 已重启");
    case "reload":
      return tr("nginx 配置已重载");
    case "enable-boot":
      return tr("nginx 已加入开机启动");
    case "disable-boot":
      return tr("nginx 已取消开机启动");
    case "uninstall":
      return tr("nginx 已删除");
  }
}
