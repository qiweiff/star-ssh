import { tr } from "../../i18n";
import { Alert, Button, type FormInstance } from "antd";
import { FileCode, FilePenLine, FolderOpen, Network, RotateCcw, Settings2, ShieldCheck, SlidersHorizontal } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import type { ConnectionPayload, SiteCertsCertRecord, SiteCertsWebsiteRecord } from "../../types";
import { WorkspacePage, WorkspacePageToolbar } from "../WorkspacePage";
import { SiteCertPath } from "./shared";
import { WebsiteForm } from "./WebsiteForm";
import { useWebsiteUpstreams, WebsiteUpstreams } from "./WebsiteUpstreams";
import type { WebsiteFormValues } from "./types";
import styles from "./WebsiteSettingsPage.module.css";

const pages = [
  { id: "basic", get label() { return tr("基础"); }, icon: Settings2 },
  { id: "security", get label() { return tr("HTTPS 与安全"); }, icon: ShieldCheck },
  { id: "requests", get label() { return tr("请求与代理"); }, icon: SlidersHorizontal },
  { id: "upstreams", get label() { return tr("负载均衡"); }, icon: Network },
  { id: "file", get label() { return tr("配置文件"); }, icon: FileCode },
  { id: "reset", get label() { return tr("重置配置"); }, icon: RotateCcw },
] as const;

export function WebsiteSettingsPage({
  form,
  connection,
  certRecords,
  editingWebsite,
  saving,
  saveError,
  resetting,
  onSave,
  onOpenConfig,
  onOpenStaticRoot,
  onResetConfig,
  onBack,
}: {
  form: FormInstance<WebsiteFormValues>;
  connection?: ConnectionPayload;
  certRecords: SiteCertsCertRecord[];
  editingWebsite: SiteCertsWebsiteRecord | null;
  saving: boolean;
  saveError: string | null;
  resetting: boolean;
  onSave: () => Promise<(string | number)[] | undefined>;
  onOpenConfig: (website: SiteCertsWebsiteRecord) => void;
  onOpenStaticRoot?: (path: string) => void;
  onResetConfig: (website: SiteCertsWebsiteRecord) => void;
  onBack: () => void;
}) {
  const [activePage, setActivePage] = useState<(typeof pages)[number]["id"]>("basic");
  const scrollRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const upstreams = useWebsiteUpstreams(connection);
  const busy = saving || resetting || upstreams.busy;
  const availablePages = editingWebsite ? pages : pages.slice(0, 4);
  const formPage = activePage === "basic" || activePage === "security" || activePage === "requests";

  useLayoutEffect(() => {
    if (saveError && scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [saveError]);

  function showPage(page: typeof activePage) {
    if (page === activePage) return;
    setActivePage(page);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }

  async function save() {
    const field = await onSave();
    if (!field) return;
    const [group, key] = field;
    if (group === "nginxOptions") {
      showPage(key === "http2" || key === "hsts" || key === "hstsSubdomains" ? "security" : "requests");
    } else if (group === "httpsPort" || group === "certId") {
      if (activePage !== "basic") showPage("security");
    } else {
      showPage("basic");
    }
  }

  return (
    <WorkspacePage
      classNames={{ root: styles.settings, header: styles.header, body: styles.scrollArea }}
      bodyRef={scrollRef}
      labelledBy={titleId}
      header={(
        <WorkspacePageToolbar
          title={editingWebsite ? tr("网站配置 · {0}", editingWebsite.name) : tr("添加网站")}
          titleId={titleId}
          onBack={onBack}
          backLabel={tr("返回网站列表")}
          backDisabled={busy}
          extra={(
            <Button
              type="primary"
              loading={saving}
              disabled={busy}
              style={{ visibility: formPage ? undefined : "hidden" }}
              onClick={() => void save()}
            >
              {editingWebsite ? tr("保存修改") : tr("保存网站")}
            </Button>
          )}
        />
      )}
    >
      {saveError && (
        <Alert
          className={styles.saveError}
          type="error"
          showIcon
          title={tr("网站保存失败")}
          description={saveError}
        />
      )}
      <div className={styles.layout}>
        <nav className={styles.navigation} aria-label={tr("网站设置")}>
          {availablePages.map(({ id, label, icon: Icon }) => (
            <Button
              key={id}
              className={styles.navButton}
              type="text"
              icon={<Icon size={15} />}
              aria-current={activePage === id ? "page" : undefined}
              disabled={busy && activePage !== id}
              onClick={() => showPage(id)}
            >
              {label}
            </Button>
          ))}
        </nav>
        <div className={styles.content}>
          <div hidden={!formPage}>
            <WebsiteForm
              activePage={activePage}
              form={form}
              connection={connection}
              certRecords={certRecords}
              upstreamNames={upstreams.groups.map((group) => group.name)}
              upstreamsLoading={upstreams.loading}
              upstreamsLoaded={upstreams.loaded}
              editingWebsite={editingWebsite}
              saving={saving}
            />
          </div>
          <div hidden={activePage !== "upstreams"}>
            <WebsiteUpstreams {...upstreams} connection={connection} />
          </div>
          {editingWebsite && activePage === "file" && (
            <WebsitePaths website={editingWebsite} onOpenConfig={onOpenConfig} onOpenStaticRoot={onOpenStaticRoot} />
          )}
          {editingWebsite && activePage === "reset" && (
            <div className={styles.panel}>
              <Alert type="warning" showIcon title={tr("将按已保存的网站设置重新生成并重载 nginx 配置。此操作会覆盖配置文件中的手动修改。")} />
              <div className="site-certs-issue-footer">
                <Button type="primary" danger loading={resetting} onClick={() => onResetConfig(editingWebsite)}>
                  {tr("重置配置")}
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>
    </WorkspacePage>
  );
}

function WebsitePaths({ website, onOpenConfig, onOpenStaticRoot }: {
  website: SiteCertsWebsiteRecord;
  onOpenConfig: (website: SiteCertsWebsiteRecord) => void;
  onOpenStaticRoot?: (path: string) => void;
}) {
  const staticRoot = website.type === "static" ? website.staticRoot?.trim() : undefined;

  return (
    <div className={styles.panel}>
      <div className={styles.path}>
        <SiteCertPath label={tr("nginx 配置文件")} value={website.configPath} />
        <Button icon={<FilePenLine size={14} />} onClick={() => onOpenConfig(website)}>{tr("在远程编辑器打开")}</Button>
      </div>
      {staticRoot && onOpenStaticRoot && (
        <div className={styles.path}>
          <SiteCertPath label={tr("静态目录")} value={staticRoot} />
          <Button icon={<FolderOpen size={14} />} onClick={() => onOpenStaticRoot(staticRoot)}>{tr("在文件管理器打开")}</Button>
        </div>
      )}
    </div>
  );
}
