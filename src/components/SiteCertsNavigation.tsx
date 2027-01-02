import { tr } from "../i18n";
import { Button, Tooltip, Typography } from "antd";
import { CircleQuestionMark, RefreshCw, ServerCog, ShieldCheck } from "lucide-react";
import type { ReactNode } from "react";

export type SiteCertsSection = "websites" | "certs" | "ca" | "nginx";

type SiteCertsSidebarProps = {
  activeTool: SiteCertsSection;
  canUseSiteCerts: boolean;
  hasNginxStatus: boolean;
  hasListenerWarning: boolean;
  running: boolean;
  installed: boolean;
  certCount?: number;
  websiteCount?: number;
  onSelect: (section: SiteCertsSection) => void;
};

export function SiteCertsSidebar({
  activeTool,
  canUseSiteCerts,
  hasNginxStatus,
  hasListenerWarning,
  running,
  installed,
  certCount,
  websiteCount,
  onSelect,
}: SiteCertsSidebarProps) {
  return (
    <aside className="site-certs-sidebar">
      <div className="site-certs-sidebar-title">
        <Typography.Text strong>{tr("证书/网站")}</Typography.Text>
        <Typography.Text type="secondary">Web / TLS / nginx</Typography.Text>
      </div>
      <SiteCertsNavItem
        section="nginx"
        activeTool={activeTool}
        label="nginx"
        badge={hasListenerWarning ? tr("异常") : nginxNavBadge(canUseSiteCerts, hasNginxStatus, running, installed)}
        icon={<ServerCog size={16} />}
        onSelect={onSelect}
      />
      <SiteCertsNavItem
        section="ca"
        activeTool={activeTool}
        label={tr("CA 与信任")}
        icon={<ShieldCheck size={16} />}
        onSelect={onSelect}
      />
      <SiteCertsNavItem
        section="certs"
        activeTool={activeTool}
        label={tr("证书管理")}
        badge={certCount?.toString() ?? "-"}
        icon={<ShieldCheck size={16} />}
        onSelect={onSelect}
      />
      <SiteCertsNavItem
        section="websites"
        activeTool={activeTool}
        label={tr("网站管理")}
        badge={websiteCount?.toString() ?? "-"}
        icon={<ServerCog size={16} />}
        onSelect={onSelect}
      />
    </aside>
  );
}

export function SiteCertsToolbar({
  activeTool,
  loading,
  onRefresh,
}: {
  activeTool: SiteCertsSection;
  loading: boolean;
  onRefresh?: () => void;
}) {
  return (
    <div className="site-certs-toolbar">
      <div className="site-certs-title">
        <div className="site-certs-title-row">
          <Typography.Text strong>
            {siteCertsSectionTitle(activeTool)}
          </Typography.Text>
          {activeTool === "ca" && (
            <Tooltip
              title={tr("在本机和需要互通的服务器上信任同一个本地 CA，即可验证由它签发的站点证书，在内网通过 HTTPS 相互访问，无需申请公网证书。")}
              trigger={["hover", "focus"]}
              placement="bottomLeft"
            >
              <button
                type="button"
                className="site-certs-title-help"
                aria-label={tr("CA 与信任说明")}
              >
                <CircleQuestionMark size={14} aria-hidden="true" />
              </button>
            </Tooltip>
          )}
        </div>
        <Typography.Text type="secondary">
          {siteCertsSectionSubtitle(activeTool)}
        </Typography.Text>
      </div>
      <Tooltip title={tr("刷新当前栏目")}>
        <Button
          size="small"
          aria-label={tr("刷新当前栏目")}
          icon={<RefreshCw size={14} />}
          loading={Boolean(onRefresh) && loading}
          disabled={!onRefresh}
          onClick={onRefresh}
        />
      </Tooltip>
    </div>
  );
}

function SiteCertsNavItem({
  section,
  activeTool,
  label,
  badge,
  icon,
  onSelect,
}: {
  section: SiteCertsSection;
  activeTool: SiteCertsSection;
  label: string;
  badge?: string;
  icon: ReactNode;
  onSelect: (section: SiteCertsSection) => void;
}) {
  return (
    <button
      type="button"
      className="site-certs-nav-item"
      aria-current={activeTool === section ? "page" : undefined}
      onClick={() => onSelect(section)}
    >
      {icon}
      <span>{label}</span>
      {badge && <strong>{badge}</strong>}
    </button>
  );
}

function nginxNavBadge(
  canUseSiteCerts: boolean,
  hasNginxStatus: boolean,
  running: boolean,
  installed: boolean,
) {
  if (!canUseSiteCerts || !hasNginxStatus) {
    return "-";
  }
  if (running) {
    return tr("运行");
  }
  if (installed) {
    return tr("已停");
  }
  return tr("未装");
}

function siteCertsSectionTitle(section: SiteCertsSection) {
  switch (section) {
    case "websites":
      return tr("网站管理");
    case "certs":
      return tr("证书管理");
    case "ca":
      return tr("CA 与信任");
    case "nginx":
      return "nginx";
  }
}

function siteCertsSectionSubtitle(section: SiteCertsSection) {
  switch (section) {
    case "websites":
      return tr("创建和维护 HTTPS 反向代理站点");
    case "certs":
      return tr("申请、续期、校验和清理远端服务端证书");
    case "ca":
      return tr("管理本地 CA 和远端系统信任");
    case "nginx":
      return tr("安装和控制隔离的远端 nginx");
  }
}
