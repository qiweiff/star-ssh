import { localizeMessage, mark, listSeparator, getLocale, tr } from "../../i18n";
import { Alert, App, Button, Select, Space, Table, Tag, Tooltip, Typography } from "antd";
import { Copy, Network, Plus, RefreshCw, Server, ShieldCheck, Users, Workflow } from "lucide-react";
import { useCallback, useState } from "react";
import type { ConnectionPayload, TerminalTab } from "../../types";
import { usePanelData } from "../../hooks/usePanelData";
import { useScopedModal } from "../../utils/tabScopedModal";
import { copyTextToClipboard } from "../../utils/clipboard";
import { appErrorMessage } from "../../utils/errors";
import { PanelData } from "../PanelData";
import { PanelTabs } from "../PanelTabs";
import { ClusterDialog, type Dialog } from "./ClusterDialog";
import { command, deployed, listClusters, nodeStatus, roles, type Certificate, type Change,
  type ClusterNode, type ClusterUser, type ClusterView } from "./api";
import styles from "./Clusters.module.css";

type Props = { connection: ConnectionPayload; tabs: TerminalTab[]; sessionId: string };
const date = (time?: number) => time ? new Date(time * 1000).toLocaleString(getLocale()) : "—";

export function ClustersPanel({ connection, tabs, sessionId }: Props) {
  const { message } = App.useApp();
  const modal = useScopedModal();
  const [selected, setSelected] = useState<string>();
  const [active, setActive] = useState("nodes");
  const [dialog, setDialog] = useState<{ options: Dialog; view?: ClusterView; actor: string }>();
  const [busy, setBusy] = useState<string>();
  const load = useCallback(() => listClusters(connection), [connection]);
  const state = usePanelData(connection, load);
  const actor = state.data?.actor;
  const items = state.data?.items ?? [];
  const view = items.find((v) => v.config.id === selected || v.local === selected) ?? items[0];
  const config = view?.config;
  const user = config?.users.find((u) => u.publicKey === actor);
  const admin = user?.role === "admin";
  const primary = config?.primary === view?.local;
  const leader = config?.nodes.find((n) => n.id === config.primary);
  const disabled = !!busy || state.loading || !!state.error;

  function open(options: Dialog) {
    if (actor) setDialog({ options, actor, view: options.kind === "create" ? undefined : view });
  }
  async function saved(local?: string) {
    setDialog(undefined);
    if (local) {
      setSelected(local);
      setActive("nodes");
    }
    await state.refresh();
  }
  async function perform(change: Change) {
    if (!actor || !config || busy) return;
    setBusy(change.action);
    try {
      await command(connection, actor, config, change);
      message.success(change.action === "sync" ? tr("已完成同步检查") : tr("操作已完成"));
    } catch (e) {
      message.error(appErrorMessage(e));
    } finally {
      await state.refresh();
      setBusy(undefined);
    }
  }
  function confirm(change: Change, title: string, content: string, okText: string, danger = true) {
    modal.confirm({ title, content, okText, cancelText: tr("取消"), okButtonProps: { danger }, onOk: () => perform(change) });
  }

  const actions = <Space wrap>
    {actor && <Button icon={<Copy size={15} />} onClick={() => void copyTextToClipboard(actor)
      .then(() => message.success(tr("已复制本机 StarSSH 用户公钥")), (e) => message.error(appErrorMessage(e)))}>{tr("复制我的公钥")}</Button>}
    <Button icon={<RefreshCw size={15} />} loading={state.loading} disabled={!!busy} onClick={() => void state.refresh()}>{tr("刷新")}</Button>
    <Button type="primary" icon={<Plus size={15} />} disabled={disabled || !actor} onClick={() => open({ kind: "create" })}>{tr("创建集群")}</Button>
  </Space>;
  const disconnect = <Button danger disabled={disabled || (primary && !!config && config.nodes.length > 1)}
    onClick={() => confirm({ action: "disconnect" }, view?.pending ? tr("取消配对？") : primary ? tr("解散集群？") : tr("移除本机集群配置？"),
      primary ? tr("将删除集群配置和节点密钥，保留服务器上的证书和网站。") :
        tr("仅移除本机集群授权与配置，保留已部署的证书。已加入的节点还需从主节点移除。"), tr("确认移除"))}>
    {view?.pending ? tr("取消配对") : primary ? tr("解散集群") : tr("清理本机副本")}</Button>;

  function details(v: ClusterView, me: ClusterUser) {
    const c = v.config;
    const peers = c.nodes.filter((n) => n.id !== c.primary);
    const pending = c.nodes.filter((n) => {
      const status = nodeStatus(v, n);
      return status === mark("待重试") || status === mark("待同步");
    });
    return <>
      <div className={styles.summary}>
        <div className={styles.heading}>
          <div className={styles.icon}><Workflow size={21} /></div>
          <div><div className={styles.title}>{c.name} <Tag color="processing">{primary ? tr("本机为主节点") : tr("本机为成员节点")}</Tag></div>
            <div className={styles.note}>{tr("主节点")} {leader?.name} {tr("· 配置 v")}{c.revision} · {me.name}（{roles[me.role]}）</div>
          </div>
        </div>
        <Space size="large" wrap>
          <span><Server size={15} /> {tr("{0} 台服务器", c.nodes.length)}</span>
          <span><ShieldCheck size={15} /> {tr("{0} 张证书", c.certificates.length)}</span>
          <span><Users size={15} /> {tr("{0} 位用户", c.users.length)}</span>
        </Space>
        <Button loading={busy === "sync"} disabled={disabled || me.role === "viewer"}
          onClick={() => void perform({ action: "sync" })}>{primary ? tr("重新分发") : tr("从主节点同步")}</Button>
      </div>
      {pending.length > 0 && <Alert type="warning" showIcon title={tr("{0} 尚未确认部署", pending.map((n) => n.name).join(listSeparator()))}
        description={tr("检查节点连接和任务记录后重试。补发会复用已有证书。")} />}
      <PanelTabs activeKey={active} onChange={setActive} items={[
        { key: "nodes", label: tr("节点管理"), children: <>
          <div className={styles.row}>
            <span className={styles.note}>{tr("按需通信。最近通信时间仅表示上次成功交换数据的时间。")}</span>
            {admin && primary && <Button type="primary" icon={<Plus size={15} />} disabled={disabled} onClick={() => open({ kind: "add" })}>{tr("添加节点")}</Button>}
          </div>
          <Table<ClusterNode> rowKey="id" size="small" pagination={false} dataSource={c.nodes} scroll={{ x: 700 }} columns={[
            { title: tr("节点名称"), render: (_, n) => <Space><Typography.Text strong>{n.name}</Typography.Text>{n.id === v.local && <Tag>{tr("本机")}</Tag>}</Space> },
            { title: tr("角色"), render: (_, n) => n.id === c.primary ? tr("主节点") : tr("成员节点") },
            { title: tr("SSH 地址"), render: (_, n) => <code>{n.host.includes(":") ? `[${n.host}]` : n.host}:{n.port}</code> },
            { title: tr("配置状态"), render: (_, n) => {
              const status = nodeStatus(v, n);
              const rec = v.receipts[n.id];
              if (status === mark("主节点")) return <Tag color="success">v{c.revision}</Tag>;
              return <Tooltip title={rec?.error && localizeMessage(rec.error)}><Tag color={status === mark("已同步") ? "success" : status === mark("未查询") ? "default" : "warning"}>
                {localizeMessage(status)}{rec?.revision ? ` · v${rec.revision}` : ""}</Tag></Tooltip>;
            } },
            { title: tr("最近通信"), render: (_, n) => n.id === v.local ? "—" : date(v.receipts[n.id]?.at) },
            { title: tr("操作"), width: 84, render: (_, n) => n.id !== c.primary && admin && (primary || n.id === v.local) ?
              <Button type="link" size="small" danger disabled={disabled} onClick={() => confirm({ action: "remove", target: n.id },
                tr("将「{0}」移出集群？", n.name), tr("停止向该节点分发，保留已部署的证书和私钥。节点离线时需在该节点清理副本，必要时重新签发证书。"), tr("移除节点"))}>
                {primary ? tr("移除") : tr("退出")}</Button> : "—" },
          ]} />
        </> },
        { key: "certs", label: tr("共享证书"), children: <>
          <div className={styles.row}>
            <span className={styles.note}>{primary ? tr("由主节点统一签发和续期，按需分发至成员。") : tr("显示本机部署进度。已部署的证书可在「证书/网站」使用。")}</span>
            {admin && (primary || !!c.issueDomains?.length) && <Space wrap>
              {primary && <Button disabled={disabled} onClick={() => open({ kind: "share" })}>{tr("分发已有证书")}</Button>}
              <Button type="primary" disabled={disabled} onClick={() => open({ kind: "issue" })}>{tr("申请集群证书")}</Button></Space>}
            {admin && !primary && !c.issueDomains?.length && <span className={styles.note}>{tr("如需现场申请，请先在主节点的集群设置中授权域名。")}</span>}
          </div>
          <Table<Certificate> size="small" rowKey="id" pagination={false} scroll={{ x: 710 }} dataSource={c.certificates} columns={[
            { title: tr("证书和域名"), render: (_, p) => <div><strong>{p.name}</strong><div className={styles.note}>{p.hosts.join(listSeparator())}</div></div> },
            { title: tr("续期策略"), render: (_, p) => <>{p.autoRenew ? tr("提前 {0} 天", p.renewDays) : tr("手动")}
              {p.problem && <div><Tag color="warning">{localizeMessage(p.problem)}</Tag></div>}</> },
            { title: tr("到期时间"), render: (_, p) => date(p.expires) },
            { title: tr("成员部署"), render: (_, p) => <Tooltip title={peers.filter((n) => p.targets.includes(n.id)).map((n) => n.name).join(listSeparator())}>
              <span>{deployed(v, p)}</span></Tooltip> },
            { title: tr("操作"), render: (_, p) => <Space size={2} wrap>
              {admin && <Button type="link" size="small" disabled={disabled} onClick={() => open({ kind: "share", certificate: p })}>{tr("部署节点")}</Button>}
              {me.role !== "viewer" && p.renewable && <Button type="link" size="small" disabled={disabled}
                onClick={() => confirm({ action: "renew", name: p.name }, tr("立即续期「{0}」？", p.name), tr("主节点将向证书颁发机构申请新证书并分发。若仅部署失败，请选择重新分发。"), tr("立即续期"), false)}>{tr("续期")}</Button>}
              {admin && <Button type="link" size="small" danger disabled={disabled}
                onClick={() => confirm({ action: "unshare", name: p.name }, tr("停止分发「{0}」？", p.name), tr("已部署的副本将保留，后续不再收到更新。"), tr("停止分发"))}>{tr("停止分发")}</Button>}
              {me.role === "viewer" && "—"}
            </Space> },
          ]} />
        </> },
        { key: "events", label: tr("任务记录"), children: <Table size="small" pagination={{ pageSize: 10, hideOnSinglePage: true }}
          dataSource={v.events.map((e, i) => ({ ...e, key: i }))} columns={[
            { title: tr("本机时间"), width: 210, render: (_, e) => date(e.at) },
            { title: tr("操作人"), dataIndex: "actor", width: 145 },
            { title: tr("事件"), dataIndex: "message", render: (value: string) => localizeMessage(value) },
          ]} /> },
        { key: "users", label: tr("成员权限"), children: <>
          <div className={styles.row}>
            <span className={styles.note}>{tr("按 StarSSH 用户公钥授权。每台设备、每份配置使用独立身份。")}</span>
            {admin && <Button type="primary" disabled={disabled} icon={<Plus size={15} />} onClick={() => open({ kind: "user" })}>{tr("授权用户")}</Button>}
          </div>
          <Table<ClusterUser> size="small" rowKey="publicKey" pagination={false} dataSource={c.users} scroll={{ x: 640 }} columns={[
            { title: tr("用户"), render: (_, u) => <Space>{u.name}{u.publicKey === actor && <Tag>{tr("我")}</Tag>}</Space> },
            { title: tr("角色"), render: (_, u) => roles[u.role] },
            { title: tr("身份公钥"), render: (_, u) => <Typography.Text code copyable={{ text: u.publicKey }}>{u.publicKey.slice(0, 12)}…{u.publicKey.slice(-7)}</Typography.Text> },
            { title: tr("操作"), render: (_, u) => admin ? <Space><Button type="link" size="small" disabled={disabled}
              onClick={() => open({ kind: "user", user: u })}>{tr("编辑")}</Button>
              <Button danger type="link" size="small" disabled={disabled} onClick={() => confirm({ action: "revoke", user: u },
                tr("撤销「{0}」的集群权限？", u.name), tr("离线节点将在下次同步时更新本地权限。此操作不会撤销系统 SSH 访问权限。"), tr("撤销权限"))}>{tr("撤销")}</Button></Space> : "—" },
          ]} />
        </> },
        { key: "settings", label: tr("设置"), children: <div className={styles.settings}>
          <strong>{tr("成员端申请证书")}</strong>
          <div className={styles.note}>{c.issueDomains?.length ? tr("集群管理员可从成员节点提交申请，允许的域名为 {0}。", c.issueDomains.join(listSeparator())) :
            tr("尚未授权。主节点管理员可以指定允许申请的域名和验证所用的 DNS 账户。")}</div>
          {primary && admin && <Space wrap>
            <Button disabled={disabled} onClick={() => open({ kind: "grantDNS" })}>{c.issueDomains?.length ? tr("修改授权") : tr("授权域名")}</Button>
            {!!c.issueDomains?.length && <Button danger disabled={disabled} onClick={() => confirm({ action: "grantDNS", domains: [], dnsAccount: "" },
              tr("关闭成员端申请？"), tr("已签发证书仍可续期和分发，成员节点将无法提交新的申请。"), tr("关闭申请"))}>{tr("关闭申请")}</Button>}
          </Space>}
          <div>{tr("集群 ID")}　<Typography.Text code copyable>{c.id}</Typography.Text></div>
          {admin && <Space wrap><Button disabled={disabled} onClick={() => open({ kind: "rename" })}>{tr("修改集群名称")}</Button>{disconnect}</Space>}
          <div className={styles.note}>{primary ? tr("解散集群前，请先移除所有成员节点。") : tr("只有主节点已移除此节点、无法正常退出时，才需要清理本机副本。")}</div>
        </div> },
      ]} />
    </>;
  }

  return <section className={`workspace-panel ${styles.panel}`} aria-label={tr("集群管理")}>
    <div className={styles.row}>
      <Space size="middle"><strong>{tr("集群")}</strong>
        {config && <Select className={styles.selector} aria-label={tr("当前集群")} value={config.id} disabled={!!busy}
          options={items.map(({ config: c }) => ({ label: c.name, value: c.id }))}
          onChange={(id) => { setSelected(id); setActive("nodes"); }} />}</Space>
      {actions}
    </div>
    <PanelData state={state} label={tr("正在读取本机集群")} layout="table">
      {!!state.data?.unreadable && <Alert type="warning" showIcon title={tr("有 {0} 份集群配置无法读取", state.data.unreadable)}
        description={tr("请检查当前服务器远端数据目录下 clusters 文件的内容和权限。其他集群仍可使用。")} />}
      {view && user ? view.pending ?
        <Alert showIcon type="warning" title={tr("正在等待主节点完成配对")} description={tr("请返回主节点重试添加，或取消本机配对。")} action={disconnect} />
        : details(view, user)
        : <div className={styles.empty}>
          <Network size={38} /><strong>{tr("让多台服务器共用一张证书")}</strong>
          <p>{tr("在当前服务器创建集群，选择需要部署证书的成员节点。主节点自动续期，关闭 StarSSH 后仍可分发。")}</p>
          <p>{tr("已有集群？请将你的公钥交给管理员授权，然后刷新。")}</p>
        </div>}
    </PanelData>
    {actor && dialog && <ClusterDialog connection={connection} actor={dialog.actor} view={dialog.view} tabs={tabs} sessionId={sessionId}
      dialog={dialog.options} close={() => setDialog(undefined)} saved={saved} />}
  </section>;
}
