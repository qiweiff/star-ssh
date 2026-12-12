import { openUrl } from "@tauri-apps/plugin-opener";
import { App, Button, Space, Tag, Tooltip, Typography } from "antd";
import { ExternalLink, RefreshCw, ServerCog } from "lucide-react";
import type { SiteCertsNginxStatus, SiteCertsWebsiteRecord } from "../../types";
import { websiteCertificateExpiry } from "../../utils/siteWebsites";
import { SiteCertList, SiteCertListText } from "./SiteCertList";
import styles from "./WebsitesSection.module.css";

type WebsitesSectionProps = {
  action: string | null;
  status: SiteCertsNginxStatus | null;
  websites: SiteCertsWebsiteRecord[];
  onReloadNginx: () => void;
  onCreateWebsite: () => void;
  onRefreshWebsites: () => void;
  onConfigureWebsite: (website: SiteCertsWebsiteRecord) => void;
  onDeleteWebsite: (website: SiteCertsWebsiteRecord) => void;
};

export function WebsitesSection({
  status,
  websites,
  action,
  onReloadNginx,
  onCreateWebsite,
  onRefreshWebsites,
  onConfigureWebsite,
  onDeleteWebsite,
}: WebsitesSectionProps) {
  return (
    <section className="site-certs-card">
      <div className="site-certs-card-header">
        <div className="site-certs-card-icon">
          <ServerCog size={18} />
        </div>
        <div>
          <Typography.Title level={5}>网站管理</Typography.Title>
          <Typography.Text type="secondary">
            创建 HTTP/HTTPS 入口，支持反向代理和静态网站。
          </Typography.Text>
        </div>
        <Space className="site-certs-card-header-actions" wrap>
          {status?.installed ? (
            <Button size="small" type="primary" onClick={onCreateWebsite}>
              添加网站
            </Button>
          ) : null}
          <Button
            size="small"
            disabled={!status?.installed || !status.running}
            loading={action === "reload"}
            onClick={onReloadNginx}
          >
            nginx reload
          </Button>
          <Tag color={websites.length ? "success" : "default"}>
            {websites.length ? `${websites.length} 个` : "未配置"}
          </Tag>
        </Space>
      </div>

      <SiteCertList
        title="已配置网站"
        rowKey="name"
        dataSource={websites}
        emptyText="还没有网站配置"
        toolbar={<Button size="small" icon={<RefreshCw size={14} />} onClick={onRefreshWebsites}>刷新</Button>}
        columns={[
          {
            title: "站点名称",
            key: "name",
            render: (_, website) => <WebsiteName website={website} />,
          },
          {
            title: "类型",
            key: "type",
            render: (_, website) => website.type === "static" ? "静态网站" : "反向代理",
          },
          {
            title: "协议",
            key: "protocols",
            render: (_, website) => [
              website.httpEnabled && "HTTP",
              website.httpsEnabled && "HTTPS",
            ].filter(Boolean).join(" / ") || "-",
          },
          {
            title: "证书过期时间",
            key: "expiry",
            render: (_, website) => <WebsiteExpiryTag website={website} />,
          },
        ]}
        actionWidth={144}
        actions={(website) => (
          <>
            <Button size="small" disabled={Boolean(action)} onClick={() => onConfigureWebsite(website)}>配置</Button>
            <Button
              size="small"
              danger
              disabled={Boolean(action)}
              loading={action === `delete-website:${website.name}`}
              onClick={() => onDeleteWebsite(website)}
            >
              删除
            </Button>
          </>
        )}
      />
    </section>
  );
}

function WebsiteName({ website }: { website: SiteCertsWebsiteRecord }) {
  const { message } = App.useApp();
  const url = website.primaryUrl;
  const label = url ? `打开 ${url}` : "站点没有可直接打开的地址";
  return (
    <div className={styles.name}>
      <SiteCertListText>{website.name}</SiteCertListText>
      <Tooltip title={label} trigger={["hover", "focus"]}>
        <Button
          className={styles.open}
          size="small"
          type="text"
          aria-label={label}
          icon={<ExternalLink size={14} />}
          disabled={!url}
          onClick={() => {
            if (url) void openUrl(url).catch((error) => message.error(String(error)));
          }}
        />
      </Tooltip>
    </div>
  );
}

function WebsiteExpiryTag({ website }: { website: SiteCertsWebsiteRecord }) {
  const expiry = websiteCertificateExpiry(website);
  if (!expiry) return "-";

  return (
    <Tooltip title={expiry.date.toLocaleString()}>
      <Tag className={styles.expiry} color={expiry.color}>{expiry.date.toLocaleDateString()}</Tag>
    </Tooltip>
  );
}
