import { localizeMessage, mark, tr } from "../../../i18n";
import { LoadingStatus, PanelLoading } from "../../Loading";
import { useCallback, useState, type ReactNode } from "react";
import { Alert, App, AutoComplete, Button, Space, Tag, Tooltip, Typography } from "antd";
import { ArrowLeft, ArrowRight, Boxes, Download, Play, RefreshCw, RotateCw, ScrollText, Server, Settings2, Square, Trash2 } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { usePanelData } from "../../../hooks/usePanelData";
import type { ConnectionPayload, SiteCertsNginxStatus, SiteCertsWebsiteRecord } from "../../../types";
import { appErrorMessage, errorText } from "../../../utils/errors";
import { useStoreIssue } from "../useStoreIssue";
import { ScopedModal, useScopedModal } from "../../../utils/tabScopedModal";
import { useAppInstaller } from "../../InstallProgress";
import type { CardProps } from "../AppStorePanel";
import { InstallDialog } from "../InstallDialog";
import { useStoreMenuGuard } from "../storeMenu";
import {
  composeAction, composeCard, composeUpgrade, composeVersion, publicOrigin, registrationWarning, syncId, upgradeRequest, websitesForTarget,
  type ComposeProgress, type ComposeStatus, type Control, type UpgradePlan,
} from "./model";
import { bindingFromDraft, bindingLabels, draftBinding, endpoint, externalBinding, proxyTarget, sameBinding, type Binding, type BindingDraft } from "./binding";
import { BindingFields } from "./BindingFields";
import { ComposeConnectionInfo } from "./ComposeConnectionInfo";
import { ComposeUpgrade } from "./ComposeUpgrade";
import { storeIcon } from "../registry";
import { DatabaseConsole } from "./DatabaseConsole";
import styles from "../AppStorePanel.module.css";
import css from "./Compose.module.css";

type Props = CardProps & {
  connection: ConnectionPayload;
  status?: ComposeStatus;
  refresh: () => Promise<void>;
  loading: boolean;
  error?: string;
};

function WebAccess({ connection, app, openWorkspace, useSyncServer, status, refreshKey, reload, disabled }: Props & {
  status: ComposeStatus; disabled: boolean; reload: number;
}) {
  const binding = status.binding!;
  const target = proxyTarget(binding);
  const sync = app.id === syncId;
  const [input, setInput] = useState<string>();
  const read = useCallback(async () => {
    const request = { connection };
    const nginx = await invoke<SiteCertsNginxStatus>("site_certs_nginx_status", { request });
    const sites = nginx.installed ? await invoke<SiteCertsWebsiteRecord[]>("site_certs_website_list", { request }) : [];
    return { nginx, urls: websitesForTarget(sites, target!) };
  }, [connection, target]);
  const { data, loading, error } = usePanelData(target ? connection : undefined, read, { refreshKey: `${refreshKey}:${reload}` });
  const urls = !error ? data?.urls ?? [] : [];
  const candidate = input ?? (urls.length === 1 ? urls[0] : "");
  const origin = publicOrigin(candidate);
  const configured = !!origin && urls.includes(origin);
  useStoreMenuGuard(false, !!input?.trim() && !configured);
  const install = data?.nginx.installed === false;
  const running = !error && !!data?.nginx.running;
  const label = install ? tr("安装 Nginx") : configured || !running ? tr("管理 Nginx") : tr("配置 HTTPS 网站");
  const canUse = !disabled && !loading && status.state === "healthy" && !!origin && (!configured || running);
  const url = origin ? new URL(origin) : undefined;
  if (!target && !sync) return null;
  return <>
    <div className={css.field}>
      <label htmlFor="compose-server">{sync ? tr("同步服务器地址") : tr("HTTPS 地址")}</label>
      <AutoComplete id="compose-server" placeholder={sync ? "https://sync.example.com" : "https://app.example.com"}
        value={candidate} options={urls.map(value => ({ value }))} onChange={setInput} allowClear
        status={candidate && !origin ? "error" : undefined} />
      <Typography.Text type="secondary">
        {candidate && !origin ? tr("请填写可从本机访问的 HTTPS 根地址，不含路径、账号和参数。") :
          configured ? running ? tr("已匹配此服务器上的 HTTPS 反向代理，请核对域名。") : tr("网站已配置，请先启动 Nginx。") :
          !target ? tr("已有容器反向代理时，填写它对外提供的 HTTPS 地址。") :
          tr("可用 Nginx 配置域名和证书，已有反向代理可直接填写地址。")}
      </Typography.Text>
    </div>
    {error && <Alert type="warning" showIcon title={tr("未能读取网站配置，{0}", error)} />}
    <Space wrap>
      {sync && <Button type="primary" disabled={!canUse || !useSyncServer} icon={<ArrowRight size={15} />}
        onClick={() => { if (origin) useSyncServer?.(origin); }}>{tr("使用此同步服务")}</Button>}
      {target && <Button disabled={disabled} loading={loading} onClick={() => openWorkspace("nginx", install,
        running && !configured ? { target, domain: url?.hostname ?? "", httpsPort: Number(url?.port) || 443 } : undefined)}>{label}</Button>}
    </Space>
    {sync && <Alert type="warning" showIcon title={externalBinding(binding)
      ? tr("此端口提供明文 HTTP，同步服务开放注册。请限制访问来源，并使用 HTTPS 连接。") : registrationWarning()} />}
  </>;
}

export function ComposeManager(props: Props) {
  const { connection, app, manage, status, loading, error, refresh, revision, openWorkspace } = props;
  const modal = useScopedModal();
  const { message } = App.useApp();
  const [pending, setPending] = useState<Control | "rebind" | "recover">();
  const [editor, setEditor] = useState<{ previous: Binding; value: BindingDraft; error?: string }>();
  const [issue, setIssue] = useStoreIssue();
  const [logs, setLogs] = useState<string>();
  const [reload, setReload] = useState(0);
  const [databaseBusy, setDatabaseBusy] = useState(false);
  const installer = useAppInstaller();
  const [plan, setPlan] = useState<UpgradePlan>();
  const working = !!pending || databaseBusy || installer.busy;
  useStoreMenuGuard(working);
  const engine = app.compose?.database;
  const card = status && composeCard(status);
  const locked = working || loading || !!error || !!status?.blocked || !status?.instance;
  const upgrade = !error ? composeUpgrade(status, app.compose!.tag, revision) : undefined;
  const request = plan && upgradeRequest(plan, upgrade);
  const updateLocked = locked || !!props.installing || !!props.catalogLoading;
  const stopped = status?.state === "stopped";
  const binding = status?.binding;
  const containerPort = status?.containerPort ?? app.compose!.port;
  const change = editor && bindingFromDraft(editor.value);
  const stale = editor && (!binding || !sameBinding(editor.previous, binding));
  const recovering = status?.state === "pending";
  const saving = pending === "rebind";
  const canSave = !locked && !stale && !recovering && !!editor && !!change && !sameBinding(editor.previous, change);
  const Icon = storeIcon(app);
  async function applyUpgrade() {
    if (updateLocked || !request || !plan) return;
    setIssue();
    setLogs(undefined);
    props.setInstalling(app.id);
    try {
      await installer.run<ComposeStatus, ComposeProgress>(
        progress => composeAction(connection, app.id, revision, request, progress),
        event => ({ stage: "custom", ...event }), refresh,
        { stage: "custom", label: plan.recovery ? mark("正在核对待恢复的版本") : mark("正在检查更新条件") });
      message.success(plan.recovery ? tr("{0} 已恢复至 {1}", app.name, plan.from) : tr("{0} 已更新至 {1}", app.name, plan.to));
    } catch (e) {
      // A Docker error can contain "timeout" or "connection refused". Keep
      // the helper's rollback result instead of classifying it as an SSH error.
      setIssue(errorText(e) || mark("操作未完成，请刷新后核对应用状态。"), "details");
    } finally {
      setReload(x => x + 1);
      setPlan(undefined);
      props.setInstalling(undefined);
    }
  }
  async function save() {
    if (!canSave || !editor || !change || !status?.instance) return;
    setPending("rebind");
    setIssue();
    try {
      await composeAction(connection, app.id, revision, {
        type: "rebind", instance: status.instance, previous: editor.previous, binding: change,
      });
      setLogs(undefined);
      setEditor(undefined);
      message.success(tr("监听设置已更新"));
    } catch (e) {
      setEditor({ ...editor, error: errorText(e) });
    } finally {
      await refresh();
      setPending(undefined);
    }
  }
  async function control(type: Control | "recover", instance: string) {
    setIssue();
    setPending(type);
    try {
      const result = await composeAction(connection, app.id, revision,
        type === "recover" ? { type, instance, rollback: status!.rollback! }
        : type === "start" || type === "restart" ? { type, instance, previous: status!.binding! }
        : { type, instance });
      if (type === "logs") setLogs(result.logs ?? "");
      else {
        await refresh();
        setLogs(undefined);
        if (type === "uninstall") {
          manage();
          message.success(tr("{0} 已卸载。可在「全部应用」中重新安装或删除保留的数据卷。", app.name));
        }
      }
    } catch (e) {
      setIssue(e);
      await refresh();
    } finally { setPending(undefined); }
  }
  function act(type: Control | "recover") {
    const id = status?.instance;
    if (!id || locked) return;
    if ((type === "start" || type === "restart") && !status.binding) return;
    if (type === "recover") {
      const rollback = status?.rollback;
      if (!rollback) return;
      modal.confirm({
        title: tr("恢复原监听设置？"), okText: tr("确认恢复"), cancelText: tr("取消"),
        content: <div className={css.field}>
          <span>{rollback.running ? tr("将重建容器并启动服务，数据卷不变。") : tr("将重建容器并保持停止，数据卷不变。")}</span>
          <span>{tr("原设置")}　{endpoint(rollback.binding) ?? tr("不映射端口")}</span>
          {externalBinding(rollback.binding) && <Alert showIcon type="warning" title={engine ? tr("其他设备可能直接访问数据库，请限制来源。") : app.id === syncId
            ? tr("同步服务开放注册，其他设备可能通过明文 HTTP 访问。请限制访问来源。")
            : tr("其他设备可能通过 HTTP 直接访问此服务，请检查访问权限。")} />}
        </div>,
        onOk: () => control(type, id),
      });
      return;
    }
    if (type === "logs" || type === "start") return void control(type, id);
    const label = { restart: tr("重启"), stop: tr("停止"), uninstall: tr("卸载") }[type];
    modal.confirm({
      title: type === "uninstall" ? tr("卸载 {0}？", app.name) : type === "restart" ? tr("重启 {0}？", app.name) : tr("停止 {0}？", app.name),
      okText: label, cancelText: tr("取消"),
      okButtonProps: { danger: type !== "restart" },
      content: type === "uninstall" ? <div className={css.field}>
        <span>{engine ? tr("将移除容器、应用网络和定时备份任务，保留数据卷、配置、密码和备份文件。请在端口转发中核对已有隧道。")
          : tr("将移除容器和应用网络，保留数据卷。已配置的网站需要单独处理。")}</span>
        <span>{tr("如需删除数据卷，请在卸载后前往「全部应用」单独删除。")}</span>
      </div>
        : tr("现有连接会中断，数据将保留。"), onOk: () => control(type, id),
    });
  }
  function renderOverview(access: ReactNode, indicator?: ReactNode) {
    if (!status || !binding) return null;
    return <div className={css.columns}>
      <ComposeConnectionInfo binding={binding} containerPort={containerPort} network={status.network} indicator={indicator}>
        {access}
      </ComposeConnectionInfo>
      <section className={css.box}>
        <div className={css.runHeader}>
          <div className={css.heading}><Server size={17} />{tr("运行信息")}</div>
          <Button size="small" disabled={locked} icon={<Settings2 size={14} />}
            onClick={() => setEditor({ previous: binding, value: draftBinding(containerPort, binding) })}>{tr("修改监听")}</Button>
        </div>
        <dl className={css.facts}>
          <dt>{tr("监听方式")}</dt><dd>{bindingLabels[binding.mode]}</dd>
          <dt>{tr("健康检查")}</dt><dd>{status.state === "healthy" ? tr("已通过") : card && localizeMessage(card.label)}</dd>
          <dt>{tr("数据卷")}</dt><dd><Typography.Text copyable>{status.volume}</Typography.Text></dd>
          <dt>{tr("编排目录")}</dt><dd><Typography.Text copyable>{status.dir}</Typography.Text></dd>
        </dl>
        <div className={styles.foot}>
          <Button icon={<ScrollText size={15} />} loading={pending === "logs"} disabled={locked} onClick={() => act("logs")}>
            {logs === undefined ? tr("运行日志") : tr("刷新日志")}
          </Button>
          <Tooltip title={stopped ? tr("卸载时保留数据卷") : tr("请先停止服务再卸载")}>
            <Button danger type="text" icon={<Trash2 size={15} />} disabled={locked || !stopped}
              loading={pending === "uninstall"} onClick={() => act("uninstall")}>{tr("卸载")}</Button>
          </Tooltip>
        </div>
      </section>
    </div>;
  }
  return <div className={styles.manager}>
    <header className={css.head}>
      <div className={styles.line}>
        <Tooltip title={tr("返回应用商店")}><Button icon={<ArrowLeft size={16} />} aria-label={tr("返回应用商店")}
          disabled={working} onClick={() => manage()} /></Tooltip>
        <div className={styles.icon}><Icon size={23} /></div>
        <div>
          <Space size={8} wrap>
            <Typography.Text strong className={css.name}>{app.name}</Typography.Text>
            {upgrade && !upgrade.recovery && <Tag color="processing">{tr("新版本")} {upgrade.to}</Tag>}
          </Space>
          <div className={styles.meta}>Docker Compose · {composeVersion(status, app.compose!.tag)}</div>
        </div>
        {card && <Tag color={recovering ? "warning" : status?.state === "healthy" ? "success" : status?.state === "unhealthy" ? "error" : "default"}>{localizeMessage(card.label)}</Tag>}
      </div>
      <Space wrap>
        <Button icon={<RefreshCw size={14} />} loading={loading || props.catalogLoading} disabled={working}
          onClick={() => { setReload(x => x + 1); void props.reloadCatalog(); void refresh(); }}>{tr("刷新")}</Button>
        {status?.installed && !recovering && <>
          {upgrade && <Button type="primary" disabled={updateLocked} icon={<Download size={15} />}
            onClick={() => setPlan(upgrade)}>{tr("更新版本")}</Button>}
          {!stopped && <Button icon={<RotateCw size={14} />} loading={pending === "restart"} disabled={locked} onClick={() => act("restart")}>{tr("重启")}</Button>}
          <Button type={stopped && !upgrade ? "primary" : "default"} danger={!stopped} icon={stopped ? <Play size={14} /> : <Square size={14} />}
            loading={pending === "stop" || pending === "start"} disabled={locked} onClick={() => act(stopped ? "start" : "stop")}>
            {stopped ? tr("启动") : tr("停止")}
          </Button>
        </>}
      </Space>
    </header>
    {issue && <Alert type="error" showIcon title={issue} closable onClose={() => setIssue()} />}
    {(error || status?.blocked) && <Alert type="error" showIcon title={error || localizeMessage(status?.blocked ?? "")} />}
    {props.catalogWarning && <Alert type="warning" showIcon title={props.catalogWarning} />}
    {!status && loading && <PanelLoading layout="cards" label={tr("正在读取应用状态")} />}
    {card && card.need !== "ready" &&
      <Alert type="warning" showIcon title={status?.engine.blocked ? localizeMessage(status.engine.blocked) : tr("请先检查 Docker 和 Compose。")}
        action={<Button onClick={() => openWorkspace("docker", true)}>{card.button}</Button>} />}
    {status && card?.need === "ready" && !status.installed && !status.blocked &&
      <Alert type="info" title={tr("当前未安装，请返回应用商店。")} />}
    {upgrade?.recovery && <Alert showIcon type="warning" title={tr("上次更新尚未完成")}
      description={tr("如果其他设备还在更新，请稍后刷新。若更新已中断，可恢复至 {0}，数据卷保持不变。", upgrade.from)}
      action={<Button disabled={updateLocked} onClick={() => setPlan(upgrade)}>{tr("恢复原版本")}</Button>} />}
    {recovering && status?.rollback && !saving && <Alert showIcon type="warning" title={tr("上次修改监听设置尚未完成")}
      description={<div className={css.field}>
        <span>{tr("原设置")}　{endpoint(status.rollback.binding) ?? tr("不映射端口")}　{tr("→　目标设置")}　{endpoint(status.rollback.attempt) ?? tr("不映射端口")}</span>
        <span>{tr("请核对当前生效的端口。若其他设备正在修改，请稍后刷新。若操作已中断，可恢复原设置。")}</span>
        {(externalBinding(status.rollback.binding) || externalBinding(status.rollback.attempt)) &&
          <span>{engine ? tr("其他设备可能直接访问数据库，请限制来源。") : tr("其他设备可能直接通过明文 HTTP 访问。")} {app.id === syncId && registrationWarning()}</span>}
      </div>}
      action={<Button disabled={locked} loading={pending === "recover"} onClick={() => act("recover")}>{tr("恢复原设置")}</Button>} />}
    {status?.installed && binding && !recovering && (engine
      ? <DatabaseConsole engine={engine} app={app} connection={connection} status={status} sessionId={props.sessionId}
          binding={binding} containerPort={containerPort} revision={revision} reload={reload} locked={locked}
          setBusy={setDatabaseBusy} refresh={refresh} renderOverview={renderOverview} />
      : renderOverview(<WebAccess key={endpoint(binding) ?? "none"} {...props} disabled={locked} status={status} reload={reload} />))}
    {status?.installed && binding && !recovering && logs !== undefined &&
      <section className={css.box}>
        <div className={styles.header}><Typography.Text strong>{tr("最近 150 行日志")}</Typography.Text>
          <Button size="small" onClick={() => setLogs(undefined)}>{tr("收起")}</Button></div>
        <pre className={styles.log}>{logs || tr("暂无运行日志")}</pre>
      </section>}
    {plan && <InstallDialog open title={`${plan.recovery ? tr("恢复") : tr("更新")} ${app.name}`} installer={installer} width={520}
      onCancel={() => setPlan(undefined)} onOk={() => void applyUpgrade()} okButtonProps={{ disabled: updateLocked || !request }}
      okText={plan.recovery ? tr("确认恢复") : tr("确认更新")} cancelText={tr("取消")}>
      <ComposeUpgrade plan={plan} database={!!engine} />
      {!installer.busy && !request && <Alert type="warning" showIcon title={error || tr("应用状态或目录已变化，请关闭窗口并重新确认。")} />}
    </InstallDialog>}
    {editor && <ScopedModal title={tr("修改监听设置")} width={608} open onCancel={() => setEditor(undefined)}
      onOk={() => void save()} okText={stopped ? tr("保存设置") : tr("保存并重建")} cancelText={tr("取消")}
      okButtonProps={{ disabled: !canSave }} confirmLoading={saving} cancelButtonProps={{ disabled: saving }}
      mask={{ closable: !saving }} keyboard={!saving} closable={!saving}>
      <div className={styles.dialog}>
        <Space wrap><Boxes size={16} /><Typography.Text strong>{app.name}</Typography.Text>
          <Typography.Text type="secondary">{tr("当前监听")}</Typography.Text>
          <Typography.Text code>{endpoint(editor.previous) ?? tr("不映射端口")}</Typography.Text>
        </Space>
        <BindingFields id={app.id} database={!!engine} port={containerPort}
          value={editor.value} onChange={value => setEditor({ ...editor, value, error: undefined })} disabled={saving} />
        <Typography.Text type="secondary">{stopped
          ? tr("保存后容器保持停止，数据卷不变。") : tr("保存后将重建容器，现有连接会短暂中断，数据卷不变。")}{" "}
          {change && proxyTarget(editor.previous) !== proxyTarget(change) && (engine
            ? tr("请在「端口转发」中关闭旧隧道，再按新地址建立连接。") : tr("已有反向代理需手动更新后端地址。"))}
        </Typography.Text>
        {saving && <LoadingStatus label={tr("正在应用监听设置")} />}
        {editor.error !== undefined && <Alert showIcon type="error" title={appErrorMessage(editor.error)} />}
        {!saving && (recovering || stale || error) && <Alert showIcon type="warning"
          title={error || tr("监听状态已变化，请关闭窗口并刷新。")} />}
      </div>
    </ScopedModal>}
  </div>;
}
