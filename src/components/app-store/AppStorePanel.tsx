import { mark, localizeMessage, tr } from "../../i18n";
import { PanelLoading, SkeletonBar } from "../Loading";
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Alert, Button, Empty, Input, Select, Space, Tabs, Tag, Tooltip, Typography } from "antd";
import { ArrowUpRight, Download, RefreshCw, RotateCcw, Search, ShieldCheck } from "lucide-react";
import { usePanelData } from "../../hooks/usePanelData";
import { useWorkspaceActive, WorkspaceActivity } from "../../utils/workspaceActivity";
import { connectionTarget } from "../../utils/terminalSessions";
import type { ConnectionPayload } from "../../types";
import { InstallProgress } from "../InstallProgress";
import { CatalogInstaller } from "./CatalogInstaller";
import { ComposeCard } from "./compose/ComposeCard";
import { AppManager } from "./AppManager";
import { useStoreProgress } from "./WorkspaceInstalls";
import { StoreMenuContext } from "./storeMenu";
import { definition, readCard } from "./registry";
import { cardBadge, emptyFilters, filterCatalog, type CardState } from "./catalogFilters";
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
  preview: boolean;
  reloadCatalog: () => Promise<void>;
  catalogLoading?: boolean;
  catalogWarning?: string;
  installing?: StoreApp["id"];
  setInstalling: (id?: StoreApp["id"]) => void;
  meta: string;
  hidden: boolean;
  managing?: string;
  manage: (id?: string) => void;
  report: (id: string, state: CardState) => void;
};

function AppCard({ app, revision, connection, openWorkspace, refreshKey, preview, installing, setInstalling,
  meta, hidden, managing, manage, report }: CardProps) {
  const id = app.id;
  const entry = definition(id);
  const Icon = entry.icon;
  const target = connection && connectionTarget(connection);
  const progress = useStoreProgress(entry.kind === "workspace" ? entry.id : undefined);
  const card = usePanelData(progress ? undefined : target, useCallback(() => readCard(connection!, id), [connection, id]),
    { refreshKey, auto: !preview || managing !== id });
  const { data, refresh, loading, error } = card;
  // While a workspace action is running the status probe is paused. Its owner
  // knows whether this is a fresh install or work on an existing installation.
  const installed = progress?.installed ?? !!data?.installed;
  const busyLabel = progress ? mark("进行中") : installing === id ? (installed ? mark("切换中") : mark("安装中")) : undefined;
  const { label, color } = cardBadge({
    busyLabel, error, label: data?.label,
    color: data?.running ? "success" : data?.label === mark("启动失败") ? "error" : "default",
  });
  const status = data?.status;
  const manageable = installed && !error && !progress && (entry.kind === "workspace" ||
    (!!status?.version && !status.blocked && !!app.releases.length && status.state !== "starting" && status.state !== "stopping"));
  useLayoutEffect(() => report(id, { installed, label, manageable, loading, failed: !!error }), [id, installed, label, manageable, loading, error, report]);
  const blocked = !!installing || loading || !!error;
  const nativeId = id as CatalogAppId;
  if (managing === id && connection && status && entry.kind !== "workspace") {
    const Manager = entry.manager ?? AppManager;
    return <WorkspaceActivity active={!preview}>
      <Manager key={target} app={{ ...app, id: nativeId }} entry={entry} connection={connection} status={status}
        refresh={refresh} loading={loading} error={error} close={() => manage()} />
    </WorkspaceActivity>;
  }
  // Keep the installer and its progress channel alive while filtering the list.
  return <article className={styles.item} aria-busy={loading} hidden={!!managing || hidden}>
    <div className={styles.line}>
      <div className={styles.icon}><Icon size={24} /></div>
      <div>
        <Typography.Text strong>{app.name}</Typography.Text>
        <div className={styles.meta}>{meta}</div>
      </div>
      <div className={styles.status}>
        {label && <Tag color={color}>{localizeMessage(label)}</Tag>}
      </div>
    </div>
    <div className={styles.description}>{localizeMessage(app.description)}</div>
    {error && <Alert type="error" showIcon title={error} />}
    {progress && entry.kind === "workspace" ? <div className={styles.foot}>
      <div className={styles.workspaceProgress}><InstallProgress step={progress.step} /></div>
      <Button size="small" onClick={() => openWorkspace(entry.id, false)}>{tr("查看进度")}</Button>
    </div> : loading && !data ? <div className={styles.foot}>
      <SkeletonBar width={104} /><SkeletonBar width={78} height={30} />
    </div> : entry.kind === "workspace" ? (
      <div className={styles.foot}>
        <Typography.Text type="secondary">{data?.version}</Typography.Text>
        <Button type={installed ? "default" : "primary"} disabled={blocked || !data}
          icon={installed ? <ArrowUpRight size={15} /> : <Download size={15} />}
          onClick={() => openWorkspace(entry.id, !installed)}>
          {(data && "button" in data && data.button) || (installed ? tr("管理") : tr("安装"))}
        </Button>
      </div>
    ) : connection && status ? (
      <CatalogInstaller app={{ ...app, id: nativeId }} connection={connection} status={status}
        revision={revision} details={entry.details(app, status)} refresh={refresh} locked={blocked}
        onInstalling={value => setInstalling(value ? nativeId : undefined)}
        onManage={() => manage(id)} />
    ) : <div className={styles.foot}>
      <Typography.Text type="secondary">v{app.releases[0]?.version}</Typography.Text>
      <Button type="primary" disabled>{tr("安装")}</Button>
    </div>}
  </article>;
}

const localCatalog = () => loadCatalog(false);
const onlineCatalog = () => loadCatalog(true);

function choices(all: string, values: Set<string>) {
  return [{ value: "", label: all }, ...Array.from(values, value => ({ value, label: localizeMessage(value) }))];
}

export function AppStorePanel(props: Props) {
  const active = useWorkspaceActive();
  const menu = useContext(StoreMenuContext);
  const visible = active && !menu?.preview;
  const [tab, setTab] = useState("all");
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState<StoreApp["id"]>();
  const [managing, manage] = useState<string>();
  const [refreshKey, bump] = useState(0);
  const [filters, setFilters] = useState(emptyFilters);
  const [states, setStates] = useState<Record<string, CardState>>({});
  const report = useCallback((id: string, state: CardState) => {
    setStates(old => old[id]?.installed === state.installed && old[id]?.label === state.label &&
      old[id]?.loading === state.loading && old[id]?.failed === state.failed &&
      old[id]?.manageable === state.manageable ? old : { ...old, [id]: state });
  }, []);
  const catalog = usePanelData("store", localCatalog);
  const { refresh, data: listing } = catalog;
  const check = useCallback(async () => {
    setChecking(true);
    try { await refresh(onlineCatalog); } finally { setChecking(false); }
  }, [refresh]);
  const checked = useRef(false);
  useEffect(() => {
    if (!visible || checked.current || !catalog.loaded) return;
    checked.current = true;
    void check();
  }, [visible, catalog.loaded, check]);
  const wasActive = useRef(visible);
  const lastRead = useRef<number>(undefined);
  useEffect(() => {
    // Reuse recent card probes across quick menu visits. Other tabs and dedicated
    // workspaces can change installations, so recheck after visiting them.
    if (menu?.invalidate) lastRead.current = 0;
    if (active && !installing) {
      const now = Date.now();
      const stale = lastRead.current !== undefined && now - lastRead.current > 30_000;
      if (stale || (visible && !wasActive.current)) bump(k => k + 1);
      if (stale || visible || lastRead.current === undefined) lastRead.current = now;
    }
    wasActive.current = visible;
  }, [active, visible, installing, menu?.invalidate]);
  const installedOnly = tab === "installed";
  const { cards, installedCount, matches, pending, categories, methods, statuses } =
    filterCatalog(listing?.apps ?? [], states, filters, installedOnly);
  const filtered = !!(filters.query.trim() || filters.category || filters.method || filters.status);
  const opened = props.connection && listing?.apps.some(a => a.id === managing) ? managing : undefined;
  const publish = menu?.report;
  useLayoutEffect(() => {
    publish?.({ apps: listing?.apps ?? [], states, current: opened, installing,
      pending: !listing && !catalog.error, failed: !!catalog.error, manage });
  }, [publish, listing, states, opened, installing, catalog.error]);
  useLayoutEffect(() => () => publish?.(undefined), [publish]);
  return <section className={styles.panel}>
    {!opened && <>
      <header className={styles.header}>
        <Tabs activeKey={tab} onChange={setTab} items={[
          { key: "all", label: tr("全部应用") },
          { key: "installed", label: props.connection ? tr("已安装 ({0})", installedCount) : tr("已安装"), disabled: !props.connection },
        ]} />
        <div className={styles.filters} role="search" aria-label={tr("应用商店")}>
          <Input className={styles.search} prefix={<Search size={15} aria-hidden="true" />}
            placeholder={tr("搜索名称、分类或描述")} aria-label={tr("搜索应用")} allowClear autoComplete="off"
            value={filters.query} onChange={e => setFilters({ ...filters, query: e.target.value })}
            suffix={<span className={styles.meta} role="status">{filtered && !pending ? tr("{0} 项", matches) : ""}</span>} />
          <Select popupMatchSelectWidth={false} className={styles.category} aria-label={tr("筛选应用分类")} options={choices(tr("全部分类"), categories)}
            value={filters.category} onChange={category => setFilters({ ...filters, category })} />
          <Select popupMatchSelectWidth={false} className={styles.method} aria-label={tr("筛选安装方式")} options={choices(tr("全部安装方式"), methods)}
            value={filters.method} onChange={method => setFilters({ ...filters, method })} />
          <Select popupMatchSelectWidth={false} className={styles.state} aria-label={tr("筛选应用状态")} options={choices(tr("全部状态"), statuses)}
            disabled={!props.connection} value={filters.status} onChange={status => setFilters({ ...filters, status })} />
          <Tooltip title={tr("重置搜索和筛选")}>
            <Button aria-label={tr("重置搜索和筛选")} type="text" icon={<RotateCcw size={15} />}
              disabled={!filtered} onClick={() => setFilters(emptyFilters)} />
          </Tooltip>
        </div>
        <Space wrap>
          {listing && <span className={styles.verified}><ShieldCheck size={15} /> {tr("已验签 · 目录 #{0}", listing.revision)}</span>}
          <Button icon={<RefreshCw size={15} />} disabled={!!installing} loading={checking || catalog.loading}
            onClick={() => { void check(); bump(k => k + 1); }}>{tr("刷新")}</Button>
        </Space>
      </header>
      {!props.connection && props.notice}
      {catalog.loading && !listing && <PanelLoading layout="cards" label={tr("正在读取应用目录")} />}
      {catalog.error && <Alert type="error" showIcon title={catalog.error} action={<Button size="small" disabled={!!installing || checking} onClick={() => void check()}>{tr("重试")}</Button>} />}
      {listing?.warning && <Alert type="warning" showIcon title={localizeMessage(listing.warning)} />}
      {listing && !matches && (pending ? <PanelLoading layout="cards" label={tr("正在检查应用状态")} /> :
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={filtered ? tr("没有匹配的应用") :
          installedOnly ? tr("当前服务器暂无已安装的商店应用") : tr("应用目录为空")}>
          {filtered && <Button onClick={() => setFilters(emptyFilters)}>{tr("清空搜索和筛选")}</Button>}
        </Empty>)}
    </>}
    <div className={opened ? undefined : styles.grid}>
      {listing && cards.map(({ app, meta, hidden }) => {
        const Card = app.compose ? ComposeCard : AppCard;
        return <Card key={app.id} {...props} app={app} revision={listing.revision}
          refreshKey={refreshKey} preview={!!menu?.preview} reloadCatalog={check} catalogLoading={checking || catalog.loading}
          catalogWarning={catalog.error || (listing.warning && localizeMessage(listing.warning))} installing={installing} setInstalling={setInstalling}
          meta={meta} hidden={hidden} managing={opened} manage={manage} report={report} />;
      })}
    </div>
  </section>;
}
