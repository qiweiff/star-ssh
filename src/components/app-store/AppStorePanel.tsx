import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Alert, Button, Empty, Space, Tabs, Tag, Typography } from "antd";
import { ArrowUpRight, Download, Globe2, Network, RefreshCw, ShieldCheck } from "lucide-react";
import { usePanelData } from "../../hooks/usePanelData";
import { useWorkspaceActive } from "../../utils/workspaceActivity";
import { invoke } from "@tauri-apps/api/core";
import type { ConnectionPayload, SiteCertsNginxStatus } from "../../types";
import { loadCatalog, storeAction, xrayLabel, type XrayStatus } from "./store";
import { XrayControls } from "./XrayControls";
import styles from "./AppStorePanel.module.css";

type Props = {
  connection?: ConnectionPayload;
  notice?: ReactNode;
  openNginx: (install: boolean) => void;
};

const localCatalog = () => loadCatalog(false);
const onlineCatalog = () => loadCatalog(true);

export function AppStorePanel({ connection, notice, openNginx }: Props) {
  const active = useWorkspaceActive();
  const [tab, setTab] = useState("all");
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const catalog = usePanelData("store", localCatalog);
  const nginx = usePanelData(connection, useCallback(() =>
    invoke<SiteCertsNginxStatus>("site_certs_nginx_status", { request: { connection } }), [connection]));
  const xray = usePanelData(connection, useCallback(() =>
    storeAction<XrayStatus>(connection!, { type: "status" }), [connection]));
  const { refresh: refreshCatalog } = catalog;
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
      void readXray();
    }
    wasActive.current = active;
  }, [active, readNginx, readXray]);

  const installed = { nginx: Boolean(nginx.data?.installed), xray: Boolean(xray.data?.version || xray.data?.external) };
  const count = Number(installed.nginx) + Number(installed.xray);
  const items = catalog.data?.apps.filter(app => tab === "all" || installed[app.id]) ?? [];
  return (
    <section className={styles.panel}>
      <header className={styles.header}>
        <Tabs activeKey={tab} onChange={setTab} items={[
          { key: "all", label: "全部应用" },
          { key: "installed", label: connection ? `已安装 (${count})` : "已安装", disabled: !connection },
        ]} />
        <Space wrap>
          {catalog.data && <span className={styles.verified}><ShieldCheck size={15} /> 已验签 · 目录 #{catalog.data.revision}</span>}
          <Button icon={<RefreshCw size={15} />} disabled={busy} loading={checking || catalog.loading}
            onClick={() => { void check(); void readNginx(); void readXray(); }}>刷新</Button>
        </Space>
      </header>
      {!connection && notice}
      {catalog.error && <Alert type="error" showIcon title={catalog.error} />}
      {catalog.data?.warning && <Alert type="warning" showIcon title={catalog.data.warning} />}
      {catalog.data && items.length === 0 && <Empty description="当前服务器暂无已安装的商店应用" />}
      <div className={styles.grid}>
        {items.map(app => {
          const web = app.id === "nginx";
          const Icon = web ? Globe2 : Network;
          const running = web ? nginx.data?.running : xray.data?.state === "running";
          const data = web ? nginx : xray;
          const label = web ? running ? "运行中" : installed.nginx ? "已停止" : "未由 StarSSH 管理"
            : xray.data && xrayLabel(xray.data);
          return <article className={styles.item} key={app.id}>
            <div className={styles.line}>
              <div className={styles.icon}><Icon size={24} /></div>
              <div>
                <Typography.Text strong>{app.name}</Typography.Text>
                <div className={styles.meta}>{web ? "网站服务" : "网络工具"} · 原生安装</div>
              </div>
              <div className={styles.status}>
                {data.loaded && <Tag color={running ? "success" : label === "启动失败" ? "error" : "default"}>{label}</Tag>}
              </div>
            </div>
            <div className={styles.description}>{app.description}</div>
            {data.error && <Alert type="error" showIcon title={data.error} />}
            {web ? (
              <div className={styles.foot}>
                <Typography.Text type="secondary">{nginx.data?.version || "内置版 · 官方源 · 独立版"}</Typography.Text>
                <Button type={installed.nginx ? "default" : "primary"} loading={nginx.loading} disabled={!nginx.data || !!nginx.error}
                  icon={installed.nginx ? <ArrowUpRight size={15} /> : <Download size={15} />}
                  onClick={() => openNginx(!installed.nginx)}>{installed.nginx ? "管理" : "安装"}</Button>
              </div>
            ) : connection && xray.data && catalog.data && !xray.error ? (
              <XrayControls connection={connection} status={xray.data} releases={app.releases} revision={catalog.data.revision}
                refresh={xray.refresh} locked={busy || xray.loading} onBusy={setBusy} />
            ) : <div className={styles.foot}>
              <Typography.Text type="secondary">v{app.releases[0]?.version}</Typography.Text>
              <Button type="primary" disabled loading={xray.loading}>安装</Button>
            </div>}
          </article>;
        })}
      </div>
    </section>
  );
}
