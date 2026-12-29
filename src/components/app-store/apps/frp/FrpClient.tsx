import { useState } from "react";
import { Alert, Button, Dropdown, Input, Select, Space, Table, Tag, Tooltip, Typography } from "antd";
import { Cable, Ellipsis, Globe, LockKeyhole, Pause, Pencil, Play, Plus, Radio, Trash2 } from "lucide-react";
import { ScopedModal } from "../../../../utils/tabScopedModal";
import { appErrorMessage } from "../../../../utils/errors";
import type { EditProps } from "./FrpManager";
import { clientConfig, clientForm, protocols, saveTunnel, tunnelForm, type ClientConfig, type Tunnel } from "./model";
import shared from "../../AppStorePanel.module.css";
import styles from "./Frp.module.css";

type Dialog = { type: "connect" } | { type: "edit" | "toggle" | "delete"; index: number };
type Props = EditProps<ClientConfig>;

export function FrpClient(props: Props) {
  const { config, locked } = props;
  const [dialog, setDialog] = useState<Dialog>();
  const rows = config?.proxies ?? [];
  return <div className={styles.section}>
    <div className={styles.connection}>
      {config ? <>
        <div>服务端地址<strong>{config.serverAddr}</strong></div>
        <div>通信端口<strong>{config.serverPort}</strong></div>
        <div>认证 Token<strong><LockKeyhole size={14} /> ••••••••</strong></div>
      </> : <div className={styles.onboarding}>
        <strong>连接到 frps 服务端</strong>填写服务端地址、通信端口和认证 Token 后即可添加隧道。
      </div>}
      <Button icon={<Pencil size={15} />} type={config ? "default" : "primary"} disabled={locked}
        onClick={() => setDialog({ type: "connect" })}>{config ? "修改连接" : "配置连接"}</Button>
    </div>
    <div>
      <div className={styles.bar}>
        <Space><span className={styles.heading}>隧道列表</span><Tag>{rows.length}</Tag></Space>
        <Button type="primary" icon={<Plus size={16} />} disabled={locked || !config}
          onClick={() => setDialog({ type: "edit", index: -1 })}>新建隧道</Button>
      </div>
      <Table<Tunnel> className={styles.table} size="middle" pagination={false} rowKey="name" scroll={{ x: 664 }}
        dataSource={rows} locale={{ emptyText: config ? "暂无隧道，点击「新建隧道」添加" : "请先配置客户端连接" }}
        columns={[
          { title: "名称", dataIndex: "name", render: (name, item) => {
            const Icon = item.customDomains ? Globe : item.type === "udp" ? Radio : Cable;
            return <span className={styles.name}><Icon size={15} />{name}</span>;
          } },
          { title: "协议", width: 78, render: (_, item) => <Tag>{item.type.toUpperCase()}</Tag> },
          { title: "本地地址", render: (_, item) => `${item.localIP.includes(":") ? "[" + item.localIP + "]" : item.localIP}:${item.localPort}` },
          { title: "远端端口 / 域名", render: (_, item) => item.remotePort ?? item.customDomains?.[0] },
          { title: "状态", width: 84, render: (_, item) =>
            <span className={styles.state} data-state={item.enabled && props.running ? "running" : "stopped"}>
              {item.enabled ? "已启用" : "已暂停"}
            </span> },
          { title: "操作", width: 102, fixed: "right", align: "right", render: (_, item, index) => <Space size={2}>
            <Button type="link" size="small" disabled={locked} onClick={() => setDialog({ type: "edit", index })}>编辑</Button>
            <Tooltip title="更多操作">
              <Dropdown trigger={["click"]} disabled={locked} menu={{ items: [
                { key: "toggle", icon: item.enabled ? <Pause size={14} /> : <Play size={14} />,
                  label: item.enabled ? "暂停隧道" : "启用隧道", onClick: () => setDialog({ type: "toggle", index }) },
                { key: "remove", icon: <Trash2 size={14} />, danger: true, label: "删除隧道",
                  onClick: () => setDialog({ type: "delete", index }) },
              ] }}>
                <Button type="text" size="small" disabled={locked} aria-label={`管理隧道 ${item.name}`} icon={<Ellipsis size={16} />} />
              </Dropdown>
            </Tooltip>
          </Space> },
        ]} />
    </div>
    {dialog && <ClientDialog {...props} dialog={dialog} close={() => setDialog(undefined)} />}
  </div>;
}

function ClientDialog({ dialog, close, config, running, locked, saving, save }: Props & { dialog: Dialog; close: () => void }) {
  const index = dialog.type === "connect" ? -1 : dialog.index;
  const item = config?.proxies[index];
  const [link, setLink] = useState(() => clientForm(config));
  const [form, setForm] = useState(() => tunnelForm(item));
  const [issue, setIssue] = useState("");
  const web = form.type === "http" || form.type === "https";
  const connect = dialog.type === "connect";
  const edit = dialog.type === "edit";
  const remove = dialog.type === "delete";
  const verb = remove ? "删除" : item?.enabled ? "暂停" : "启用";
  const title = connect ? (config ? "修改客户端连接" : "配置客户端连接") : edit ? (item ? "编辑隧道" : "新建隧道") : `${verb}隧道「${item?.name}」？`;
  const action = connect || (edit && item) ? "保存" : edit ? (running ? "创建" : "创建并启用") : verb;
  const expose = edit ? item?.enabled !== false : dialog.type === "toggle" && !item?.enabled;

  async function submit() {
    try {
      setIssue("");
      if (connect) await save(clientConfig(link, config));
      else if (config) {
        if (edit) await save(saveTunnel(config, form, index));
        else {
          const proxies = [...config.proxies];
          if (remove) proxies.splice(index, 1);
          else proxies[index] = { ...proxies[index], enabled: !proxies[index].enabled };
          await save({ ...config, proxies });
        }
      }
      close();
    } catch (reason) { setIssue(appErrorMessage(reason)); }
  }
  return <ScopedModal open width={480} title={title} onCancel={() => { if (!saving) close(); }} closable={!saving}
    cancelText="取消" cancelButtonProps={{ disabled: saving }} confirmLoading={saving} onOk={() => void submit()}
    okText={running ? action + "并重启" : action} okButtonProps={{ disabled: locked, danger: remove }}>
    <div className={shared.dialog}>
      {connect ? <>
        <div className={styles.split}>
          <label className={styles.field}>服务端地址<Input placeholder="frp.example.com" value={link.host} disabled={locked}
            onChange={e => setLink({ ...link, host: e.target.value })} /></label>
          <label className={styles.field}>通信端口<Input inputMode="numeric" value={link.port} disabled={locked}
            onChange={e => setLink({ ...link, port: e.target.value })} /></label>
        </div>
        <label className={styles.field}>认证 Token<Input.Password value={link.token} autoComplete="new-password" disabled={locked}
          onChange={e => setLink({ ...link, token: e.target.value })} /></label>
        <Typography.Text type="secondary">请填写与服务端相同的认证 Token。</Typography.Text>
        {config && link.host.trim() !== config.serverAddr && config.proxies.some(p => p.enabled) &&
          <Alert showIcon type="warning" title="已启用的隧道将转到新的服务端，请确认地址可信。" />}
      </> : edit && <>
        <div className={styles.split}>
          <label className={styles.field}>隧道名称<Input placeholder="例如 相册服务" disabled={locked}
            value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} /></label>
          <div className={styles.field}>协议<Select aria-label="隧道协议" disabled={locked} value={form.type}
            options={protocols.map(value => ({ value, label: value.toUpperCase() }))}
            onChange={type => setForm({ ...form, type })} /></div>
          <label className={styles.field}>本地地址<Input value={form.host} disabled={locked}
            onChange={e => setForm({ ...form, host: e.target.value })} /></label>
          <label className={styles.field}>本地端口<Input inputMode="numeric" value={form.port} disabled={locked}
            onChange={e => setForm({ ...form, port: e.target.value })} /></label>
        </div>
        {web ? <label className={styles.field}>域名<Input placeholder="docs.example.com" value={form.domain} disabled={locked}
          onChange={e => setForm({ ...form, domain: e.target.value })} />
          <Typography.Text type="secondary">请将域名解析到服务端，并配置对应的 {form.type.toUpperCase()} 入口端口。</Typography.Text>
        </label> : <label className={styles.field}>远端端口<Input inputMode="numeric" placeholder="例如 6100" value={form.remote}
          disabled={locked} onChange={e => setForm({ ...form, remote: e.target.value })} /></label>}
      </>}
      {remove && <Typography.Text>将从客户端配置中删除此隧道，原本地服务不受影响。</Typography.Text>}
      {expose && <Alert type="warning" showIcon title="启用后，外部用户可通过服务端访问这个本地服务。" />}
      {running && <Typography.Text type="secondary">重启 frpc 时，当前客户端的所有隧道会短暂中断。</Typography.Text>}
      {issue && <Alert showIcon type="error" title={issue} />}
    </div>
  </ScopedModal>;
}
