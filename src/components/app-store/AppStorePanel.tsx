import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Alert, Button, Empty, Space, Tabs, Tag, Typography } from "antd";
import { ArrowUpRight, Download, Globe2, Network, RefreshCw, ShieldCheck, type LucideIcon } from "lucide-react";
import { usePanelData, type PanelDataStatus } from "../../hooks/usePanelData";
import { useWorkspaceActive } from "../../utils/workspaceActivity";
import { invoke } from "@tauri-apps/api/core";
import type { ConnectionPayload, SiteCertsNginxStatus } from "../../types";
import { InstallProgress } from "../InstallProgress";
import { loadCatalog, storeAction, xrayLabel, type CatalogAppId, type NativeStatus, type StoreAction, type XrayStatus } from "./store";
import { CatalogInstaller, type InstallDetails } from "./CatalogInstaller";
import { XrayControls } from "./XrayControls";
import styles from "./AppStorePanel.module.css";

type Props = {
  connection?: ConnectionPayload;
  notice?: ReactNode;
  openNginx: (install: boolean) => void;
};

type CatalogCard = {
  icon: LucideIcon;
  category: string;
  panel: PanelDataStatus<NativeStatus>;
  installed: boolean;
  label?: string;
  details: InstallDetails;
  controls?: ReactNode;
};

const localCatalog = () => loadCatalog(false);
const onlineCatalog = () => loadCatalog(true);

export function AppStorePanel({ connection, notice, openNginx }: Props) {
  const active = useWorkspaceActive();
  const [tab, setTab] = useState("all");
  const [checking, setChecking] = useState(false);
  const [pending, setPending] = useState<StoreAction["type"]>();
  const [installing, setInstalling] = useState<CatalogAppId>();
  const busy = !!pending || !!installing;
  const catalog = usePanelData("store", localCatalog);
  const nginx = usePanelData(connection, useCallback(() =>
    invoke<SiteCertsNginxStatus>("site_certs_nginx_status", { request: { connection } }), [connection]));
  const xray = usePanelData(connection, useCallback(() =>
    storeAction<XrayStatus>(connection!, { type: "status" }), [connection]));
  const { refresh: refreshCatalog, data: listing } = catalog;
  const check = useCallback(async () => {
    setChecking(true);
    try { await refreshCatalog(onlineCatalog); } finally { setChecking(false); }
  }, [refreshCatalog]);
  const checked = useRef(false);
  useEffect(() => {
    if (!active || checked.current || !catalog.loaded) return;
    checked.current = true;
    void check();
  }, [active, catalog.loaded, check]);
  const wasActive = useRef(active);
  const { refresh: readNginx } = nginx;
  const { refresh: readXray } = xray;
  useEffect(() => {
    if (active && !wasActive.current) {
      void readNginx();
      if (!busy) void readXray();
    }
    wasActive.current = active;
  }, [active, busy, readNginx, readXray]);

  const managed = Boolean(nginx.data?.installed);
  const cards: Record<CatalogAppId, CatalogCard> = {
    xray: {
      icon: Network, category: "网络工具", panel: xray,
      installed: Boolean(xray.data?.version || xray.data?.external),
      label: xray.data && xrayLabel(xray.data),
      details: {
        source: "XTLS / Xray-core · 本机校验后上传",
        service: "star-ssh-xray.service · systemd 临时用户",
        notice: xray.data?.state === "running"
          ? "切换版本会重启服务并中断现有连接。新版本启动失败时将尝试恢复旧版本。"
          : "安装后保持停止，不修改防火墙。已有配置会先校验并保留。",
        success: xray.data?.configured ? undefined : "安装成功，请先配置 Xray-core",
      },
      controls: connection && xray.data && <XrayControls connection={connection} status={xray.data}
        refresh={xray.refresh} locked={xray.loading || !!installing} pending={pending} setPending={setPending} />,
    },
  };
  const count = Number(managed) + Object.values(cards).filter(card => card.installed).length;
  return (
    <section className={styles.panel}>
      <header className={styles.header}>
        <Tabs activeKey={tab} onChange={setTab} items={[
          { key: "all", label: "全部应用" },
          { key: "installed", label: connection ? `已安装 (${count})` : "已安装", disabled: !connection },
        ]} />
        <Space wrap>
          {listing && <span className={styles.verified}><ShieldCheck size={15} /> 已验签 · 目录 #{listing.revision}</span>}
          <Button icon={<RefreshCw size={15} />} disabled={busy} loading={checking || catalog.loading}
            onClick={() => { void check(); void readNginx(); void readXray(); }}>刷新</Button>
        </Space>
      </header>
      {!connection && notice}
      {catalog.error && <Alert type="error" showIcon title={catalog.error} />}
      {listing?.warning && <Alert type="warning" showIcon title={listing.warning} />}
      {listing && tab === "installed" && !count && <Empty description="当前服务器暂无已安装的商店应用" />}
      <div className={styles.grid}>
        {listing?.apps.map(app => {
          const id = app.id;
          const card = id === "nginx" ? undefined : cards[id];
          const Icon = card?.icon ?? Globe2;
          const data = card?.panel ?? nginx;
          const installed = card ? card.installed : managed;
          const running = card ? card.panel.data?.state === "running" : nginx.data?.running;
          const label = card ? card.label : running ? "运行中" : installed ? "已停止" : "未由 StarSSH 管理";
          // Filtering must not unmount the controls that own an in-flight install.
          return <article className={styles.item} key={app.id} hidden={tab === "installed" && !installed}>
            <div className={styles.line}>
              <div className={styles.icon}><Icon size={24} /></div>
              <div>
                <Typography.Text strong>{app.name}</Typography.Text>
                <div className={styles.meta}>{card?.category ?? "网站服务"} · 原生安装</div>
              </div>
              <div className={styles.status}>
                {installing === app.id
                  ? <Tag color="processing">{installed ? "切换中" : "安装中"}</Tag>
                  : data.loaded && <Tag color={running ? "success" : label === "启动失败" ? "error" : "default"}>{label}</Tag>}
              </div>
            </div>
            <div className={styles.description}>{app.description}</div>
            {data.error && <Alert type="error" showIcon title={data.error} />}
            {data.loading && !data.loaded ? (
              <div className={styles.foot}>
                <InstallProgress step={{ stage: "checking" }} version={app.releases[0]?.version} />
              </div>
            ) : id === "nginx" ? (
              <div className={styles.foot}>
                <Typography.Text type="secondary">{nginx.data?.version || "内置版 · 官方源 · 独立版"}</Typography.Text>
                <Button type={managed ? "default" : "primary"} loading={nginx.loading} disabled={!nginx.data || !!nginx.error}
                  icon={managed ? <ArrowUpRight size={15} /> : <Download size={15} />}
                  onClick={() => openNginx(!managed)}>{managed ? "管理" : "安装"}</Button>
              </div>
            ) : connection && card?.panel.data ? (
              <>
                {/* Keep the original install error visible if the follow-up status read also fails. */}
                <CatalogInstaller app={{ ...app, id }} connection={connection} status={card.panel.data}
                  revision={listing.revision} details={card.details} refresh={card.panel.refresh}
                  locked={busy || card.panel.loading || !!card.panel.error}
                  onInstalling={value => setInstalling(value ? id : undefined)} />
                {!card.panel.error && card.controls}
              </>
            ) : <div className={styles.foot}>
              <Typography.Text type="secondary">v{app.releases[0]?.version}</Typography.Text>
              <Button type="primary" disabled>安装</Button>
            </div>}
          </article>;
        })}
      </div>
    </section>
  );
}
