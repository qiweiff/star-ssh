import { useEffect, useMemo, useState } from "react";
import { Alert, App, Button, Descriptions, Empty, Input, QRCode, Select, Space, Tooltip, Typography } from "antd";
import { ArrowDownToLine, ArrowRight, ArrowUpRight, Ban, Cable, Copy, KeyRound, Monitor, Pencil, Plus, QrCode, ShieldCheck, SquarePen, Trash2, UserRound } from "lucide-react";
import { qrCodeColors } from "../../../../theme/palettes";
import { copyTextToClipboard } from "../../../../utils/clipboard";
import { ScopedModal, useScopedModal } from "../../../../utils/tabScopedModal";
import type { EditorProps } from "../../registry";
import { InboundForm } from "./InboundForm";
import { clientSettings, decode, encode, exposureWarning, names, newUser, securityNames, securityOf, shareLink, visionFlow, type Client, type Inbound } from "./model";
import styles from "./Xray.module.css";

type Dialog = { kind: "inbound"; index: number } | { kind: "client"; index: number } |
  { kind: "qr" | "params"; user: Client };

function ClientForm({ row, index, save, close, locked }: {
  row: Inbound; index: number; save: (users: Client[]) => void; close: () => void; locked: boolean;
}) {
  const [name, setName] = useState(row.users[index]?.name ?? "");
  const [error, setError] = useState("");
  function submit() {
    if (locked) return;
    const trimmed = name.trim();
    if (!trimmed) return setError("请填写用户名称。");
    if (row.users.some((u, i) => u.name === trimmed && i !== index)) return setError("此入站已有同名用户。");
    save(index < 0 ? [...row.users, newUser(trimmed, row.protocol)]
      : row.users.map((u, i) => i === index ? { ...u, name: trimmed } : u));
  }
  return <ScopedModal open title={index < 0 ? "添加用户" : "编辑用户"} okText="保存到草稿" okButtonProps={{ disabled: locked }} cancelText="取消" onCancel={close} onOk={submit}>
    <div className={styles.dialog}>
      <Typography.Text type="secondary">{row.tag} · {names[row.protocol]} · {row.port}</Typography.Text>
      <label>用户名称<Input value={name} autoFocus autoComplete="off" maxLength={48} placeholder="例如 个人手机" onPressEnter={submit}
        onChange={e => { setName(e.target.value); setError(""); }} /></label>
      {index < 0 && <Typography.Text type="secondary">自动生成独立凭据，应用后生效。</Typography.Text>}
      {error && <Alert showIcon type="error" title={error} />}
    </div>
  </ScopedModal>;
}

function Secret({ value }: { value: string }) {
  const [visible, setVisible] = useState(false);
  return <Space wrap>
    <Typography.Text code copyable={{ text: value }}>{visible ? value : "••••••••"}</Typography.Text>
    <Button size="small" type="link" onClick={() => setVisible(!visible)}>{visible ? "隐藏" : "显示"}</Button>
  </Space>;
}

function ClientInfo({ row, user, client, qr, close }: {
  row: Inbound; user: Client; client: NonNullable<ReturnType<typeof clientSettings>>; qr: boolean; close: () => void;
}) {
  const link = qr ? shareLink(row, user, client) : undefined;
  const label = ["socks", "trojan"].includes(row.protocol) ? "密码" : "UUID";
  return <ScopedModal open title={qr ? "连接二维码" : "连接参数"} onCancel={close} footer={<Button onClick={close}>关闭</Button>}>
    <div className={styles.dialog}>
      <Alert type="warning" showIcon title="仅分享给受信任的人。凭据可用于连接此入站。" />
      {link ? <div className={styles.qr}>
        <QRCode type="svg" value={link} marginSize={4} bordered={false} size={248} {...qrCodeColors} />
        <strong>{row.tag} · {user.name}</strong>
      </div> : <Descriptions column={1} size="small" items={[
        { key: "user", label: "用户", children: user.name },
        { key: "host", label: "地址", children: row.listen === "127.0.0.1" ? "127.0.0.1（仅服务器本机）" : client.host },
        { key: "port", label: "端口", children: client.port },
        { key: "protocol", label: "协议", children: names[row.protocol] },
        { key: "secret", label, children: <Secret value={user.secret} /> },
        { key: "transport", label: "传输", children: row.path ? "WebSocket · " + row.path : "TCP" },
        { key: "security", label: "传输安全", children: securityNames[securityOf(row)] },
        ...(client.sni ? [{ key: "sni", label: "SNI", children: client.sni }] : []),
        ...(row.vision ? [{ key: "flow", label: "流控", children: visionFlow }] : []),
        ...("pbk" in client ? [
          { key: "pbk", label: "公钥（Password）", children: <Secret value={client.pbk} /> },
          { key: "sid", label: "Short ID", children: client.sid ? <Secret value={client.sid} /> : "空" },
          { key: "fp", label: "指纹", children: client.fp },
        ] : []),
      ]} />}
    </div>
  </ScopedModal>;
}

export function XrayEditor({ connection, text, dirty, locked, page, change, navigate, openJSON }: EditorProps) {
  const modal = useScopedModal();
  const { message } = App.useApp();
  const model = useMemo(() => decode(text), [text]);
  const [selected, select] = useState(0);
  const [dialog, setDialog] = useState<Dialog>();
  const [override, setOverride] = useState<{ tag: string; address: string }>();
  const close = () => setDialog(undefined);
  const rows = model?.inbounds ?? [];
  const index = Math.min(selected, Math.max(0, rows.length - 1));
  const row = rows[index];
  const address = override && override.tag === row?.tag ? override.address : "";
  const host = row?.host || connection.host;
  const client = useMemo(() => row && clientSettings(row, address.trim() || host), [row, address, host]);
  // Never reopen a previous user's credentials after refresh or a change of endpoint.
  useEffect(() => {
    setDialog(current => current?.kind === "qr" || current?.kind === "params" ? undefined : current);
  }, [client, locked, dirty]);
  if (!model) return <Alert type="info" showIcon title="此配置包含可视化编辑器暂不支持的字段或规则"
    description="为保留原配置，请在 JSON 配置中查看和修改。"
    action={<Button onClick={openJSON}>打开 JSON</Button>} />;
  function commit(inbounds: Inbound[]) {
    if (locked) return;
    setOverride(undefined);
    change(encode({ ...model, inbounds }));
    close();
  }
  function replace(i: number, value: Inbound) { commit(rows.map((r, j) => i === j ? value : r)); }
  function saveInbound(value: Inbound) {
    if (dialog?.kind !== "inbound") return;
    if (dialog.index < 0) { select(rows.length); commit([...rows, value]); }
    else replace(dialog.index, value);
  }
  function remove(user?: Client) {
    modal.confirm({
      title: user ? `移除用户「${user.name}」？` : `删除入站「${row.tag}」？`,
      content: user ? "应用配置后，该用户的连接凭据将失效。" : `该入站下的 ${row.users.length} 个用户也会被移除。应用后生效。`,
      okText: user ? "移除" : "删除", okButtonProps: { danger: true }, cancelText: "取消",
      onOk: () => user ? replace(index, { ...row, users: row.users.filter(u => u !== user) }) : commit(rows.filter(r => r !== row)),
    });
  }
  async function copy(link: string) {
    try { await copyTextToClipboard(link); message.success("连接链接已复制，含登录凭据，请勿公开分享"); }
    catch { message.error("无法写入剪贴板，请稍后重试"); }
  }
  const create = <Button type={row ? "link" : "primary"} disabled={locked} icon={<Plus size={15} />}
    onClick={() => setDialog({ kind: "inbound", index: -1 })}>新增入站</Button>;
  const edit = () => setDialog({ kind: "inbound", index });
  const local = row?.listen === "127.0.0.1";
  const password = row && ["socks", "trojan"].includes(row.protocol);
  const external = !local && row?.protocol !== "socks";
  const security = row ? securityOf(row) : "none";
  const warning = row && exposureWarning(row.listen, row.protocol, security);
  return <div className={styles.editor}>
    {!row ? <Empty description="还没有入站，添加第一个入站或导入现有配置">
      <Space wrap>{create}<Button onClick={openJSON}>导入 JSON</Button></Space>
    </Empty> : page === "routes" ? <section className={styles.rules}>
      <strong>入站与出站</strong>
      {rows.map((r, i) => <div className={styles.rule} key={r.tag}>
        <div><strong>{r.tag}</strong><div className={styles.hint}>{names[r.protocol]} · {r.port}</div></div>
        <ArrowRight size={16} />
        <Select aria-label={r.tag + " 的出站策略"} value={r.exit} disabled={locked}
          options={[{ value: "direct", label: "直连" }, { value: "block", label: "阻断" }]}
          onChange={exit => replace(i, { ...r, exit })} />
        <ArrowRight size={16} />
        <Space>{r.exit === "direct" ? <ArrowUpRight size={16} /> : <Ban size={16} />}{r.exit}</Space>
      </div>)}
    </section> : <div className={styles.layout}>
      <aside className={styles.side}>
        <div className={styles.head}><strong>入站　{rows.length}</strong>
          <Select className={styles.pick} aria-label="选择入站" value={index} onChange={select}
            options={rows.map((r, i) => ({ value: i, label: r.tag + " · " + r.port }))} />
          {create}
        </div>
        <div className={styles.list}>
          {rows.map((r, i) => <button type="button" key={r.tag} aria-pressed={index === i} onClick={() => select(i)}>
            {r.listen === "127.0.0.1" ? <Monitor size={17} /> : <Cable size={17} />}
            <span><strong>{r.tag}</strong><small>{names[r.protocol]} · {r.port}</small></span>
          </button>)}
        </div>
      </aside>
      <section className={styles.detail}>
        <div className={styles.head}>
          <strong className={styles.heading}>{row.tag}</strong>
          <Space size={2}>
            <Button type="link" disabled={locked} onClick={edit} icon={<SquarePen size={15} />}>编辑入站</Button>
            <Tooltip title="删除入站"><Button type="text" danger disabled={locked} aria-label="删除入站" onClick={() => remove()} icon={<Trash2 size={15} />} /></Tooltip>
          </Space>
        </div>
        <div className={styles.flow}>
          <button type="button" disabled={locked} onClick={edit}>
            <ArrowDownToLine size={18} /><span><strong>{names[row.protocol]} · {row.port}</strong><small>{row.listen}</small></span>
          </button>
          <ArrowRight size={16} />
          <button type="button" disabled={locked} onClick={edit}>
            {security !== "none" ? <ShieldCheck size={18} /> : <Monitor size={18} />}
            <span><strong>{row.path ? "WebSocket" : "TCP"}{security !== "none" && " + " + securityNames[security]}</strong>
              <small>{row.reality ? `SNI · ${row.reality.serverNames[0]}` : row.host || (local ? "仅限本机" : "无传输安全层")}</small></span>
          </button>
          <ArrowRight size={16} />
          <button type="button" onClick={() => navigate("routes")} data-exit={row.exit}>
            {row.exit === "direct" ? <ArrowUpRight size={18} /> : <Ban size={18} />}
            <span><strong>{row.exit === "direct" ? "直连" : "阻断"}</strong><small>{row.exit}</small></span>
          </button>
        </div>
        {warning && <Alert type="warning" showIcon title={warning} />}
        {!local && <div className={styles.address}>
          <label>分享地址
            <Input aria-label="分享地址" size="small" autoComplete="off" allowClear placeholder={host} value={address} status={client ? undefined : "error"}
              onChange={e => setOverride({ tag: row.tag, address: e.target.value })} />
          </label>
          <Typography.Text type={client ? "secondary" : "danger"}>
            {client ? "仅用于本次分享，可填写域名或 IP，端口可省略。" : "请填写有效的分享地址，例如 server.example.com:443。"}
          </Typography.Text>
        </div>}
        <div className={styles.head}><strong>用户　{row.users.length}</strong>
          <Button type="primary" disabled={locked} icon={<Plus size={15} />} onClick={() => setDialog({ kind: "client", index: -1 })}>添加用户</Button>
        </div>
        <div className={styles.users}>
          <div className={styles.columns}><span>用户名称</span><span>{password ? "密码" : "UUID"}</span><span>操作</span></div>
          {row.users.map((u, i) => {
            const link = !dirty && !locked && client ? shareLink(row, u, client) : undefined;
            const hint = dirty ? "请先应用配置" : !client ? "请检查分享地址" : "含登录凭据，请勿公开分享";
            const longLink = !!link && link.length > 2200;
            return <div className={styles.user} key={u.name}>
              <span><UserRound size={16} />{u.name}</span>
              <code>{password || u.secret.length <= 12 ? "••••••••" : u.secret.slice(0, 8) + "…" + u.secret.slice(-4)}</code>
              <Space size={2} wrap>
                {external && <><Tooltip title={hint}><Button size="small" type="link" disabled={!link} onClick={() => link && void copy(link)}
                  icon={<Copy size={14} />}>复制链接</Button></Tooltip>
                  <Tooltip title={longLink ? "链接较长，请直接复制" : link ? "连接二维码" : hint}><Button size="small" type="text" disabled={!link || longLink}
                    aria-label={u.name + " 的二维码"} icon={<QrCode size={16} />} onClick={() => setDialog({ kind: "qr", user: u })} /></Tooltip></>}
                <Tooltip title="连接参数"><Button size="small" type={external ? "text" : "link"} disabled={dirty || locked || !client} aria-label={u.name + " 的连接参数"}
                  icon={<KeyRound size={15} />} onClick={() => setDialog({ kind: "params", user: u })}>{!external && "连接参数"}</Button></Tooltip>
                <Tooltip title="编辑用户"><Button size="small" type="text" disabled={locked} aria-label={"编辑用户 " + u.name}
                  icon={<Pencil size={15} />} onClick={() => setDialog({ kind: "client", index: i })} /></Tooltip>
                <Tooltip title={row.users.length === 1 ? "请保留一个用户，或删除整个入站" : "移除用户"}>
                  <Button size="small" type="text" danger disabled={locked || row.users.length === 1} aria-label={"移除用户 " + u.name}
                    icon={<Trash2 size={15} />} onClick={() => remove(u)} />
                </Tooltip>
              </Space>
            </div>;
          })}
        </div>
      </section>
    </div>}
    {dialog?.kind === "inbound" && <InboundForm locked={locked} connection={connection} index={dialog.index} rows={rows} close={close} save={saveInbound} />}
    {dialog?.kind === "client" && <ClientForm locked={locked} index={dialog.index} row={row} save={users => replace(index, { ...row, users })} close={close} />}
    {client && !dirty && !locked && (dialog?.kind === "qr" || dialog?.kind === "params") && row.users.includes(dialog.user) &&
      <ClientInfo qr={dialog.kind === "qr"} row={row} user={dialog.user} client={client} close={close} />}
  </div>;
}
