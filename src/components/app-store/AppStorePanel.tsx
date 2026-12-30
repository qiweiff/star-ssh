import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Alert, Button, Empty, Space, Tabs, Tag, Typography } from "antd";
import { ArrowUpRight, Download, RefreshCw, ShieldCheck } from "lucide-react";
import { usePanelData } from "../../hooks/usePanelData";
import { useWorkspaceActive } from "../../utils/workspaceActivity";
import { connectionTarget } from "../../utils/terminalSessions";
import type { ConnectionPayload } from "../../types";
import { InstallProgress } from "../InstallProgress";
import { CatalogInstaller } from "./CatalogInstaller";
import { ComposeCard } from "./compose/ComposeCard";
import { AppManager } from "./AppManager";
import { useStoreProgress } from "./WorkspaceInstalls";
import { definition, readCard } from "./registry";
import { loadCatalog, type CatalogAppId, type StoreApp, type StoreProxy, type WorkspaceAppId } from "./store";
import styles from "./AppStorePanel.module.css";

type Props = {
  sessionId?: string;
  connection?: ConnectionPayload;
  notice?: ReactNode;
  openWorkspace: (id: WorkspaceAppId, install: boolean, proxy?: StoreProxy) => void;
  useSyncServer?: (url: string) => void;
};

export type CardProps = Props & {
  app: StoreApp;
  revision: number;
  refreshKey: number;
  reloadCatalog: () => Promise<void>;
  installing?: StoreApp["id"];
  setInstalling: (id?: StoreApp["id"]) => void;
  filtered: boolean;
  managing?: string;
  manage: (id?: string) => void;
  report: (id: string, installed: boolean) => void;
};

function AppCard({ app, revision, connection, openWorkspace, refreshKey, installing, setInstalling,
  filtered, managing, manage, report }: CardProps) {
  const id = app.id;
  const entry = definition(id);
  const Icon = entry.icon;
  const target = connection && connectionTarget(connection);
  const progress = useStoreProgress(entry.kind === "workspace" ? entry.id : undefined);
  const card = usePanelData(progress ? undefined : target, useCallback(() => readCard(connection!, id), [connection, id]), { refreshKey });
  const { data, refresh, loading, error } = card;
  // While a workspace action is running the status probe is paused. Its owner
  // knows whether this is a fresh install or work on an existing installation.
  const installed = progress?.installed ?? !!data?.installed;
  useEffect(() => report(id, installed), [id, installed, report]);
  const status = data?.status;
  const blocked = !!installing || loading || !!error;
  const nativeId = id as CatalogAppId;
  if (managing === id && connection && status && entry.kind !== "workspace") {
    const Manager = entry.manager ?? AppManager;
    return <Manager key={target} app={{ ...app, id: nativeId }} entry={entry} connection={connection} status={status}
      refresh={refresh} loading={loading} error={error} close={() => manage()} />;
  }
  // Keep the installer and its progress channel alive while filtering the list.
  return <article className={styles.item} hidden={!!managing || (filtered && !installed)}>
    <div className={styles.line}>
      <div className={styles.icon}><Icon size={24} /></div>
      <div>
        <Typography.Text strong>{app.name}</Typography.Text>
        <div className={styles.meta}>{entry.category} · 原生安装</div>
      </div>
      <div className={styles.status}>
        {progress ? <Tag color="processing">进行中</Tag> :
          installing === id ? <Tag color="processing">{installed ? "切换中" : "安装中"}</Tag> :
          data && <Tag color={data.running ? "success" : data.label === "启动失败" ? "error" : "default"}>{data.label}</Tag>}
      </div>
    </div>
    <div className={styles.description}>{app.description}</div>
    {error && <Alert type="error" showIcon title={error} />}
    {progress && entry.kind === "workspace" ? <div className={styles.foot}>
      <div className={styles.workspaceProgress}><InstallProgress step={progress.step} /></div>
      <Button size="small" onClick={() => openWorkspace(entry.id, false)}>查看进度</Button>
    </div> : loading && !data ? <div className={styles.foot}>
      <InstallProgress step={{ stage: "checking" }} version={app.releases[0]?.version} />
    </div> : entry.kind === "workspace" ? (
      <div className={styles.foot}>
        <Typography.Text type="secondary">{data?.version}</Typography.Text>
        <Button type={installed ? "default" : "primary"} disabled={blocked || !data}
          icon={installed ? <ArrowUpRight size={15} /> : <Download size={15} />}
          onClick={() => openWorkspace(entry.id, !installed)}>
          {(data && "button" in data && data.button) || (installed ? "管理" : "安装")}
        </Button>
      </div>
    ) : connection && status ? (
      <CatalogInstaller app={{ ...app, id: nativeId }} connection={connection} status={status}
        revision={revision} details={entry.details(app, status)} refresh={refresh} locked={blocked}
        onInstalling={value => setInstalling(value ? nativeId : undefined)}
        onManage={() => manage(id)} />
    ) : <div className={styles.foot}>
      <Typography.Text type="secondary">v{app.releases[0]?.version}</Typography.Text>
      <Button type="primary" disabled>安装</Button>
    </div>}
  </article>;
}

const localCatalog = () => loadCatalog(false);
const onlineCatalog = () => loadCatalog(true);

export function AppStorePanel(props: Props) {
  const active = useWorkspaceActive();
  const [tab, setTab] = useState("all");
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState<StoreApp["id"]>();
  const [managing, manage] = useState<string>();
  const [refreshKey, bump] = useState(0);
  const [installed, setInstalled] = useState<Record<string, boolean>>({});
  const report = useCallback((id: string, value: boolean) => {
    setInstalled(old => old[id] === value ? old : { ...old, [id]: value });
  }, []);
  const catalog = usePanelData("store", localCatalog);
  const { refresh, data: listing } = catalog;
  const check = useCallback(async () => {
    setChecking(true);
    try { await refresh(onlineCatalog); } finally { setChecking(false); }
  }, [refresh]);
  const checked = useRef(false);
  useEffect(() => {
    if (!active || checked.current || !catalog.loaded) return;
    checked.current = true;
    void check();
  }, [active, catalog.loaded, check]);
  const wasActive = useRef(active);
  useEffect(() => {
    if (active && !wasActive.current && !installing) bump(k => k + 1);
    wasActive.current = active;
  }, [active, installing]);
  const count = listing?.apps.filter(a => installed[a.id]).length ?? 0;
  const opened = props.connection && listing?.apps.some(a => a.id === managing) ? managing : undefined;
  return <section className={styles.panel}>
    {!opened && <>
      <header className={styles.header}>
        <Tabs activeKey={tab} onChange={setTab} items={[
          { key: "all", label: "全部应用" },
          { key: "installed", label: props.connection ? `已安装 (${count})` : "已安装", disabled: !props.connection },
        ]} />
        <Space wrap>
          {listing && <span className={styles.verified}><ShieldCheck size={15} /> 已验签 · 目录 #{listing.revision}</span>}
          <Button icon={<RefreshCw size={15} />} disabled={!!installing} loading={checking || catalog.loading}
            onClick={() => { void check(); bump(k => k + 1); }}>刷新</Button>
        </Space>
      </header>
      {!props.connection && props.notice}
      {catalog.error && <Alert type="error" showIcon title={catalog.error} />}
      {listing?.warning && <Alert type="warning" showIcon title={listing.warning} />}
      {listing && tab === "installed" && !count && <Empty description="当前服务器暂无已安装的商店应用" />}
    </>}
    <div className={opened ? undefined : styles.grid}>
      {listing?.apps.map(app => {
        const Card = app.compose ? ComposeCard : AppCard;
        return <Card key={app.id} {...props} app={app} revision={listing.revision}
          refreshKey={refreshKey} reloadCatalog={refresh} installing={installing} setInstalling={setInstalling}
          filtered={tab === "installed"} managing={opened} manage={manage} report={report} />;
      })}
    </div>
  </section>;
}
