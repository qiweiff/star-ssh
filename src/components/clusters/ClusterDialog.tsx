import { mark, tr } from "../../i18n";
import { Alert, Form, Input, InputNumber, Select, Typography } from "antd";
import { useCallback, useState } from "react";
import type { ConnectionPayload, TerminalTab } from "../../types";
import { usePanelData } from "../../hooks/usePanelData";
import { appErrorMessage, errorText } from "../../utils/errors";
import { ScopedModal } from "../../utils/tabScopedModal";
import { PanelData } from "../PanelData";
import { command, pairCandidates, roles, type Catalog, type Certificate, type Change, type ClusterNode,
  type ClusterUser, type ClusterView, type Role } from "./api";
import styles from "./Clusters.module.css";

export type Dialog =
  | { kind: "create" | "add" | "rename" | "issue" | "grantDNS" }
  | { kind: "share"; certificate?: Certificate }
  | { kind: "user"; user?: ClusterUser };

const titles = { get create() { return tr("创建集群"); }, get add() { return tr("添加节点"); }, get rename() { return tr("修改集群名称"); }, get issue() { return tr("申请集群证书"); }, get share() { return tr("分发已有证书"); }, get user() { return tr("授权 StarSSH 用户"); }, get grantDNS() { return tr("授权成员端申请证书"); } };
const required = [{ required: true, get message() { return tr("请填写此项"); } }];
type Fields = {
  name: string; username: string; host: string; port: number; nodeName: string; tab: string;
  publicKey: string; role: Role; domains: string; approved: string[]; dnsAccount: string; targets: string[]; renewDays: number;
};

export function ClusterDialog({ connection, actor, view, dialog, tabs, sessionId, close, saved }: {
  connection: ConnectionPayload; actor: string; view?: ClusterView; dialog: Dialog;
  tabs: TerminalTab[]; sessionId: string; close: () => void; saved: (id?: string) => Promise<void>;
}) {
  const [form] = Form.useForm<Fields>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const config = view?.config;
  const { kind } = dialog;
  const current = config?.users.find((user) => user.publicKey === actor);
  const user = dialog.kind === "user" ? dialog.user : undefined;
  const cert = dialog.kind === "share" ? dialog.certificate : undefined;
  const nodes = config?.nodes.filter((node) => node.id !== config.primary) ?? [];
  const leader = config?.nodes.find((node) => node.id === config.primary);
  const choices = pairCandidates(tabs, sessionId);
  const load = useCallback(() => command<Catalog>(connection, actor, config, { action: "catalog" }), [connection, actor, config]);
  const delegated = kind === "issue" && view?.local !== config?.primary;
  const needsCatalog = kind === "grantDNS" || (kind === "issue" && !delegated) || (kind === "share" && !cert);
  const catalog = usePanelData(needsCatalog ? config : undefined, load);
  const initial = {
    name: kind === "rename" ? config?.name : cert?.name ?? user?.name, role: user?.role ?? "viewer",
    publicKey: user?.publicKey, targets: cert?.targets ?? (view && config && view.local !== config.primary ? [view.local] : []),
    nodeName: kind === "create" ? connection.name || connection.host : undefined, host: kind === "create" ? connection.host : undefined,
    port: kind === "create" ? connection.port : 22, renewDays: 30,
    domains: kind === "grantDNS" ? config?.issueDomains?.join(", ") : undefined,
  };

  async function submit(v: Fields) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    const node = { name: v.nodeName?.trim(), host: v.host?.trim(), port: v.port };
    const name = v.name?.trim();
    try {
      let change: Change;
      switch (kind) {
        case "create":
          change = { action: kind, node, name, user: { name: v.username.trim() } };
          break;
        case "add": {
          const target = choices.find((item) => item.value === v.tab);
          if (!target || !config || !leader || !current) throw new Error(mark("请重新连接并选择成员服务器"));
          const member = await command<ClusterNode>(target.connection, actor, config, {
            action: "prepare", node, name: config.name, user: { name: current.name }, leader,
          });
          change = { action: "add", node: member };
          break;
        }
        case "user":
          change = { action: kind, user: { name, publicKey: v.publicKey.trim(), role: v.role } };
          break;
        case "rename": change = { action: kind, name }; break;
        case "share": change = { action: kind, name, targets: v.targets ?? [] }; break;
        case "grantDNS":
          change = { action: kind, domains: v.domains.trim().split(/[，,\s]+/), dnsAccount: v.dnsAccount };
          break;
        case "issue":
          change = { action: kind, name, domains: delegated ? v.approved : v.domains.trim().split(/[，,\s]+/), dnsAccount: delegated ? "approved" : v.dnsAccount,
            targets: v.targets ?? [], renewDays: v.renewDays };
      }
      const result = await command<boolean | ClusterNode>(connection, actor, config, change);
      await saved(typeof result === "object" ? result.id : undefined);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const blocked = (kind === "add" && !choices.length) || (needsCatalog && (!catalog.loaded || !!catalog.error));
  return <ScopedModal open centered title={cert ? tr("调整部署节点") : user ? tr("修改用户权限") : titles[kind]}
    classNames={{ body: styles.formBody }} onCancel={close} width={554} closable={!busy} keyboard={!busy} mask={{ closable: !busy }}
    onOk={() => form.submit()} confirmLoading={busy} okButtonProps={{ disabled: blocked || busy }}
    cancelText={tr("取消")} cancelButtonProps={{ disabled: busy }}
    okText={kind === "add" ? tr("验证并加入") : kind === "issue" ? tr("申请并分发") : kind === "create" ? tr("创建集群") : kind === "share" ? tr("确认分发") : tr("保存")}>
    <Form form={form} layout="vertical" initialValues={initial} onFinish={(values) => void submit(values)} disabled={busy}>
      {kind === "add" && <>
        <Form.Item name="tab" label={tr("成员服务器")} rules={required}
          extra={tr("请先在另一个 SSH 标签页以 root 连接目标服务器，并启用远端 helper。")}>
          <Select placeholder={tr("选择已连接的服务器")} options={choices.map(({ value, label }) => ({ value, label }))}
            onChange={(value) => {
              const c = choices.find((opt) => opt.value === value)?.connection;
              if (c) form.setFieldsValue({ host: c.host, port: c.port, nodeName: c.name || c.host });
            }} />
        </Form.Item>
      </>}
      {kind !== "add" && kind !== "share" && kind !== "grantDNS" && (
        <Form.Item name="name" label={kind === "user" ? tr("用户名称") : kind === "issue" ? tr("证书名称") : tr("集群名称")} rules={required}>
          <Input maxLength={64} autoFocus />
        </Form.Item>
      )}
      {kind === "create" && <Form.Item label={tr("我的名字")} name="username" rules={required} extra={tr("你将成为此集群的首位管理员。")}><Input maxLength={32} /></Form.Item>}
      {(kind === "add" || kind === "create") && <>
        <Form.Item name="nodeName" label={kind === "create" ? tr("主节点名称") : tr("节点名称")} rules={required}><Input maxLength={48} /></Form.Item>
        <div className={styles.address}>
          <Form.Item name="host" label={tr("集群内 SSH 地址")} rules={required}><Input placeholder={tr("节点间可达的 IP 或主机名")} /></Form.Item>
          <Form.Item name="port" label={tr("端口")} rules={required}><InputNumber min={1} max={65535} precision={0} /></Form.Item>
        </div>
        <Alert type="info" showIcon title={kind === "create" ? tr("当前服务器将负责配置更新和证书续期") : tr("将双向验证主机密钥和 SSH 连接")}
          description={kind === "create" ? tr("将生成独立节点密钥，复用每日证书续期任务。添加成员时会在两端写入仅限集群命令的 SSH 授权。")
            : tr("在两台服务器的 root authorized_keys 中添加仅限集群命令的授权，并在成员启用每日检查。失败后可重试，或在成员端取消配对。")} />
      </>}
      {kind === "user" && <>
        <Form.Item name="publicKey" label={tr("用户身份公钥")} rules={required} extra={tr("请对方打开「集群 → 复制我的公钥」，通过可信渠道核对公钥。每台设备需单独授权。")}>
          <Input disabled={!!user || busy} autoComplete="off" />
        </Form.Item>
        <Form.Item name="role" label={tr("角色")} rules={required}>
          <Select options={Object.entries(roles).map(([value, label]) => ({ value, label }))} />
        </Form.Item>
        <Typography.Text type="secondary">{tr("管理员可更改配置和授权，运维可同步和续期。只读用户可查看集群信息。拥有系统 root 权限的人仍可直接操作服务器。")}</Typography.Text>
      </>}
      {needsCatalog && <PanelData state={catalog} label={tr("正在读取主节点证书和 DNS 账户")}>
        {kind === "share" ? <Form.Item name="name" label={tr("主节点证书")} rules={required}
          extra={tr("请先在主节点申请证书。已共享证书可在列表中调整部署节点。")}>
          <Select showSearch placeholder={tr("选择证书")} options={catalog.data?.certificates
            .filter(({ id }) => !config?.certificates.some((p) => p.name === id)).map(({ id, name }) => ({ value: id, label: name }))} />
        </Form.Item> : <>
          <Form.Item name="domains" label={kind === "grantDNS" ? tr("可申请的域名") : tr("域名")} rules={required}><Input placeholder="example.com, *.example.com" /></Form.Item>
          <Form.Item name="dnsAccount" label={tr("主节点 DNS 账户")} rules={required}
            extra={catalog.data?.dns.length === 0 ? tr("请先在主节点的证书管理中添加 DNS 账户") : tr("由主节点通过 Let's Encrypt 自动 DNS 验证，密钥算法为 ECDSA P-256。")}>
            <Select placeholder={tr("请选择 DNS 账户")} options={catalog.data?.dns.map(({ id, name }) => ({ value: id, label: name }))} />
          </Form.Item>
          {kind === "grantDNS" && <Alert type="warning" showIcon title={tr("集群管理员可从成员节点申请这些域名的证书")}
            description={tr("每个名称单独授权。授权 *.example.com 将允许申请通配符证书。DNS 凭据仅保存在主节点。")} />}
        </>}
      </PanelData>}
      {delegated && <Form.Item name="approved" label={tr("主节点已授权的域名")} rules={required}
        extra={tr("由「{0}」通过 Let's Encrypt 自动 DNS 验证并续期。", leader?.name)}>
        <Select mode="multiple" placeholder={tr("选择域名")} options={config?.issueDomains?.map((value) => ({ value, label: value }))} />
      </Form.Item>}
      {kind === "issue" && <Form.Item name="renewDays" label={tr("提前续期天数")} rules={required}><InputNumber min={1} max={89} precision={0} /></Form.Item>}
      {(kind === "share" || kind === "issue") && <>
        {cert && <Form.Item name="name" label={tr("主节点证书")}><Input disabled /></Form.Item>}
        <Form.Item name="targets" label={tr("部署到成员节点")} extra={tr("留空仅保留在主节点。取消授权不会删除此前部署的文件。")}>
          <Select mode="multiple" placeholder={tr("选择需要使用此证书的节点")} options={nodes.map((n) => ({ label: n.name, value: n.id }))} />
        </Form.Item>
        <Alert type="warning" showIcon title={tr("所选节点将获得证书和对应的私钥")} description={tr("仅选择可信服务器。主节点上的 DNS 凭据和 ACME 账户私钥不会分发。")} />
      </>}
      {error && <Alert showIcon type="error" title={appErrorMessage(error)} />}
    </Form>
  </ScopedModal>;
}
