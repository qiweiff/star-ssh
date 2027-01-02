import { tr } from "../../../../i18n";
import { useEffect, useMemo, useState } from "react";
import { Alert, App, Button, Descriptions, Empty, Input, QRCode, Select, Space, Tooltip, Typography } from "antd";
import { ArrowDownToLine, ArrowRight, ArrowUpRight, Ban, Cable, Copy, KeyRound, Monitor, Pencil, Plus, QrCode, ShieldCheck, SquarePen, Trash2, UserRound } from "lucide-react";
import { qrCodeColors } from "../../../../theme/palettes";
import { copyTextToClipboard } from "../../../../utils/clipboard";
import { ScopedModal, useScopedModal } from "../../../../utils/tabScopedModal";
import type { EditorProps } from "../../registry";
import { InboundForm } from "./InboundForm";
import { TcpTargets } from "./TcpTargets";
import { clientSecurity, clientSettings, decode, duplicateUsernames, encode, names, newUser, securityNames, securityOf, shareLink, userLabel, visionFlow, type Client, type Inbound } from "./model";
import { inboundWarnings, localListener, socketListener } from "./warnings";
import styles from "./Xray.module.css";

type Dialog = { kind: "inbound"; index: number } | { kind: "client"; index: number } |
  { kind: "qr" | "params"; user: Client };

function ClientForm({ row, index, save, close, locked }: {
  row: Inbound; index: number; save: (users: Client[]) => void; close: () => void; locked: boolean;
}) {
  const [name, setName] = useState(row.users[index]?.name ?? "");
  const [duplicate, setDuplicate] = useState(false);
  function submit() {
    if (locked) return;
    const trimmed = name.trim();
    const users = index < 0 ? [...row.users, newUser(trimmed, row.protocol)]
      : row.users.map((u, i) => i === index ? { ...u, name: trimmed } : u);
    if (duplicateUsernames(row.protocol, users)) return setDuplicate(true);
    save(users);
  }
  return <ScopedModal open title={index < 0 ? tr("添加用户") : tr("编辑用户")} okText={tr("保存到草稿")} okButtonProps={{ disabled: locked }} cancelText={tr("取消")} onCancel={close} onOk={submit}>
    <div className={styles.dialog}>
      <Typography.Text type="secondary">{row.tag} · {names[row.protocol]} · {row.port}</Typography.Text>
      <label>{tr("用户名称")}<Input value={name} autoFocus autoComplete="off" placeholder={row.protocol === "socks" ? tr("SOCKS 登录账号") : tr("可选，例如 个人手机")} onPressEnter={submit}
        onChange={e => { setName(e.target.value); setDuplicate(false); }} /></label>
      {row.protocol === "socks" && (!name.trim() || row.users.some((u, i) => u.name === name.trim() && i !== index)) &&
        <Alert type="warning" showIcon title={name.trim() ? tr("同名账号只有最后一个密码生效。") : tr("用户名为空时，部分客户端无法登录。")} />}
      {row.anonymous ? <Alert type="info" showIcon title={tr("当前无需认证。账号会保留，切换到「用户名和密码」并应用后才会生效。")} />
        : index < 0 && <Typography.Text type="secondary">{tr("自动生成独立凭据，应用后生效。")}</Typography.Text>}
      {duplicate && <Alert showIcon type="error" title={tr("此入站已有同名用户，名称不区分大小写。")} />}
    </div>
  </ScopedModal>;
}

function Secret({ value }: { value: string }) {
  const [visible, setVisible] = useState(false);
  return <Space wrap>
    <Typography.Text code copyable={{ text: value }}>{visible ? value : "••••••••"}</Typography.Text>
    <Button size="small" type="link" onClick={() => setVisible(!visible)}>{visible ? tr("隐藏") : tr("显示")}</Button>
  </Space>;
}

function inactiveReason(row: Inbound, index: number) {
  if (row.anonymous) return tr("当前无需认证，此账号暂不生效。");
  if (row.protocol === "socks" && row.users.some((u, i) => i > index && u.name === row.users[index].name)) {
    return tr("密码已被后面的同名账号覆盖。");
  }
}

function ClientInfo({ row, user, client, qr, close }: {
  row: Inbound; user: Client; client: ReturnType<typeof clientSettings>; qr: boolean; close: () => void;
}) {
  const link = qr && client ? shareLink(row, user, client) : undefined;
  const security = client ?? clientSecurity(row);
  const inactive = inactiveReason(row, row.users.indexOf(user));
  const label = ["socks", "trojan"].includes(row.protocol) ? tr("密码") : "UUID";
  return <ScopedModal open title={qr ? tr("连接二维码") : tr("连接参数")} onCancel={close} footer={<Button onClick={close}>{tr("关闭")}</Button>}>
    <div className={styles.dialog}>
      <Alert type="warning" showIcon title={inactive ?? tr("仅分享给受信任的人。凭据可用于连接此入站。")} />
      {link ? <div className={styles.qr}>
        <QRCode type="svg" value={link} marginSize={4} bordered={false} size={248} {...qrCodeColors} />
        <strong>{row.tag} · {userLabel(user, row.users.indexOf(user))}</strong>
      </div> : <Descriptions column={1} size="small" items={[
        { key: "user", label: tr("用户"), children: user.name || tr("（空）") },
        { key: "host", label: client ? tr("地址") : tr("监听地址"), children: localListener(row.listen) ? row.listen + " " + tr("（仅服务器本机）") : client?.host || row.listen || tr("所有网卡") },
        ...(!socketListener(row.listen) ? [{ key: "port", label: tr("端口"), children: client?.port ?? row.port }] : []),
        { key: "protocol", label: tr("协议"), children: names[row.protocol] },
        { key: "secret", label, children: user.secret ? <Secret value={user.secret} /> : tr("（空）") },
        { key: "transport", label: tr("传输"), children: row.path ? "WebSocket · " + row.path : "TCP" },
        { key: "security", label: tr("传输安全"), children: securityNames[securityOf(row)] },
        ...(security?.sni ? [{ key: "sni", label: "SNI", children: security.sni }] : []),
        ...(row.vision ? [{ key: "flow", label: tr("流控"), children: visionFlow }] : []),
        ...(security?.pbk ? [
          { key: "pbk", label: tr("公钥（Password）"), children: <Secret value={security.pbk} /> },
          { key: "sid", label: "Short ID", children: security.sid ? <Secret value={security.sid} /> : tr("空") },
          { key: "fp", label: tr("指纹"), children: security.fp },
        ] : []),
      ]} />}
    </div>
  </ScopedModal>;
}

export function XrayEditor({ connection, version, text, dirty, locked, page, change, navigate, openJSON }: EditorProps) {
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
  if (!model) return <Alert type="info" showIcon title={tr("此配置包含可视化编辑器暂不支持的字段或规则")}
    description={tr("为保留原配置，请在 JSON 配置中查看和修改。若 SSH 不通，请检查实际监听端口的服务。即使未配置出站规则，Xray 也可能拦截私网连接。")}
    action={<Button onClick={openJSON}>{tr("打开 JSON")}</Button>} />;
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
      title: user ? tr("移除用户「{0}」？", userLabel(user, row.users.indexOf(user))) : tr("删除入站「{0}」？", row.tag),
      content: !user ? tr("该入站下的 {0} 个用户也会被移除。应用后生效。", row.users.length)
        : row.users.length === 1 ? tr("这是最后一个用户。移除后入站仍会监听。")
        : tr("应用配置后，该用户的连接凭据将失效。"),
      okText: user ? tr("移除") : tr("删除"), okButtonProps: { danger: true }, cancelText: tr("取消"),
      onOk: () => user ? replace(index, { ...row, users: row.users.filter(u => u !== user) }) : commit(rows.filter(r => r !== row)),
    });
  }
  async function copy(link: string) {
    try { await copyTextToClipboard(link); message.success(tr("连接链接已复制，含登录凭据，请勿公开分享")); }
    catch { message.error(tr("无法写入剪贴板，请稍后重试")); }
  }
  const create = <Button type={row ? "link" : "primary"} disabled={locked} icon={<Plus size={15} />}
    onClick={() => setDialog({ kind: "inbound", index: -1 })}>{tr("新增入站")}</Button>;
  const edit = () => setDialog({ kind: "inbound", index });
  const local = row && localListener(row.listen);
  const password = row && ["socks", "trojan"].includes(row.protocol);
  const external = !local && row?.protocol !== "socks";
  const security = row ? securityOf(row) : "none";
  const warnings = row ? inboundWarnings(row, rows, index, connection.host) : [];
  return <div className={styles.editor}>
    {!row ? <Empty description={tr("还没有入站，添加第一个入站或导入现有配置")}>
      <Space wrap>{create}<Button onClick={openJSON}>{tr("导入 JSON")}</Button></Space>
    </Empty> : page === "routes" ? <section className={styles.rules}>
      <strong>{tr("入站与出站")}</strong>
      <div className={styles.hint}>{tr("默认直连，StarSSH 不添加出站限制。Xray 可能拦截对私网或回环地址的访问。需要通过代理连接内网 SSH 时，可为对应入站放行目标 IP 和端口。")}</div>
      {rows.map((r, i) => <div className={styles.rule} key={r.tag}>
        <div><strong>{r.tag}</strong><div className={styles.hint}>{names[r.protocol]} · {r.port}</div></div>
        <ArrowRight size={16} />
        <Select aria-label={tr("{0} 的出站策略", r.tag)} value={r.exit} disabled={locked}
          options={[{ value: "direct", label: tr("直连") }, { value: "block", label: tr("阻断") }]}
          onChange={exit => replace(i, { ...r, exit })} />
        <ArrowRight size={16} />
        <TcpTargets row={r} version={version} locked={locked} save={next => replace(i, next)} />
      </div>)}
      <div className={styles.hint}>{tr("这里只管理 star-ssh-xray.service。若规则未生效，请确认代理端口由此服务监听，并核对「运行日志」。")}</div>
    </section> : <div className={styles.layout}>
      <aside className={styles.side}>
        <div className={styles.head}><strong>{tr("入站")}　{rows.length}</strong>
          <Select className={styles.pick} aria-label={tr("选择入站")} value={index} onChange={select}
            options={rows.map((r, i) => ({ value: i, label: r.tag + " · " + r.port }))} />
          {create}
        </div>
        <div className={styles.list}>
          {rows.map((r, i) => <button type="button" key={r.tag} aria-pressed={index === i} onClick={() => select(i)}>
            {localListener(r.listen) ? <Monitor size={17} /> : <Cable size={17} />}
            <span><strong>{r.tag}</strong><small>{names[r.protocol]} · {r.port}</small></span>
          </button>)}
        </div>
      </aside>
      <section className={styles.detail}>
        <div className={styles.head}>
          <strong className={styles.heading}>{row.tag}</strong>
          <Space size={2}>
            <Button type="link" disabled={locked} onClick={edit} icon={<SquarePen size={15} />}>{tr("编辑入站")}</Button>
            <Tooltip title={tr("删除入站")}><Button type="text" danger disabled={locked} aria-label={tr("删除入站")} onClick={() => remove()} icon={<Trash2 size={15} />} /></Tooltip>
          </Space>
        </div>
        <div className={styles.flow}>
          <button type="button" disabled={locked} onClick={edit}>
            <ArrowDownToLine size={18} /><span><strong>{names[row.protocol]} · {socketListener(row.listen) ? "Unix" : row.port}</strong><small>{row.listen || tr("所有网卡")}</small></span>
          </button>
          <ArrowRight size={16} />
          <button type="button" disabled={locked} onClick={edit}>
            {security !== "none" ? <ShieldCheck size={18} /> : <Monitor size={18} />}
            <span><strong>{row.path ? "WebSocket" : "TCP"}{security !== "none" && " + " + securityNames[security]}</strong>
              <small>{row.reality ? `SNI · ${row.reality.serverNames[0] || tr("空")}` : row.host || (security === "tls" ? tr("未设置域名") : local ? tr("仅限本机") : tr("无传输安全层"))}</small></span>
          </button>
          <ArrowRight size={16} />
          <button type="button" onClick={() => navigate("routes")} data-exit={row.exit}>
            {row.exit === "direct" ? <ArrowUpRight size={18} /> : <Ban size={18} />}
            <span><strong>{row.exit === "direct" ? tr("直连") : tr("阻断")}</strong><small>{row.exit}</small></span>
          </button>
        </div>
        {warnings.map(title => <Alert key={title} type="warning" showIcon title={title} />)}
        {!local && row.users.length > 0 && !row.anonymous && <div className={styles.address}>
          <label>{tr("分享地址")}
            <Input aria-label={tr("分享地址")} size="small" autoComplete="off" allowClear placeholder={host} value={address} status={client ? undefined : "error"}
              onChange={e => setOverride({ tag: row.tag, address: e.target.value })} />
          </label>
          <Typography.Text type={client ? "secondary" : "danger"}>
            {client ? tr("仅用于本次分享，可填写域名或 IP，端口可省略。") : tr("请填写分享地址和具体端口，例如 server.example.com:443。")}
          </Typography.Text>
        </div>}
        <div className={styles.head}><strong>{tr("用户")}　{row.users.length}</strong>
          <Button type="primary" disabled={locked} icon={<Plus size={15} />} onClick={() => setDialog({ kind: "client", index: -1 })}>{tr("添加用户")}</Button>
        </div>
        <div className={styles.users}>
          {row.users.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={tr("暂无用户")} />
            : <div className={styles.columns}><span>{tr("用户名称")}</span><span>{password ? tr("密码") : "UUID"}</span><span>{tr("操作")}</span></div>}
          {row.users.map((u, i) => {
            const label = userLabel(u, i);
            const inactive = inactiveReason(row, i);
            const link = !dirty && !locked && client ? shareLink(row, u, client) : undefined;
            const hint = dirty ? tr("请先应用配置") : !client ? tr("请检查分享地址") : tr("含登录凭据，请勿公开分享");
            const longLink = !!link && link.length > 2200;
            return <div className={styles.user} key={i}>
              <span><UserRound size={16} /><span>{label}{inactive && <small className={styles.hint}>{inactive}</small>}</span></span>
              <code>{!u.secret ? tr("（空）") : password || !/^[0-9a-f-]{36}$/i.test(u.secret) ? "••••••••" : u.secret.slice(0, 8) + "…" + u.secret.slice(-4)}</code>
              <Space size={2} wrap>
                {external && <><Tooltip title={hint}><Button size="small" type="link" disabled={!link} onClick={() => link && void copy(link)}
                  icon={<Copy size={14} />}>{tr("复制链接")}</Button></Tooltip>
                  <Tooltip title={longLink ? tr("链接较长，请直接复制") : link ? tr("连接二维码") : hint}><Button size="small" type="text" disabled={!link || longLink}
                    aria-label={tr("{0} 的二维码", label)} icon={<QrCode size={16} />} onClick={() => setDialog({ kind: "qr", user: u })} /></Tooltip></>}
                <Tooltip title={tr("连接参数")}><Button size="small" type={external ? "text" : "link"} disabled={dirty || locked} aria-label={tr("{0} 的连接参数", label)}
                  icon={<KeyRound size={15} />} onClick={() => setDialog({ kind: "params", user: u })}>{!external && tr("连接参数")}</Button></Tooltip>
                <Tooltip title={tr("编辑用户")}><Button size="small" type="text" disabled={locked} aria-label={tr("编辑用户") + " " + label}
                  icon={<Pencil size={15} />} onClick={() => setDialog({ kind: "client", index: i })} /></Tooltip>
                <Tooltip title={tr("移除用户")}>
                  <Button size="small" type="text" danger disabled={locked} aria-label={tr("移除用户") + " " + label}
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
    {row && !dirty && !locked && (dialog?.kind === "qr" || dialog?.kind === "params") && row.users.includes(dialog.user) &&
      <ClientInfo qr={dialog.kind === "qr"} row={row} user={dialog.user} client={client} close={close} />}
  </div>;
}
