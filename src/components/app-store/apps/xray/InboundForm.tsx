import { tr } from "../../../../i18n";
import { useCallback, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Alert, App, AutoComplete, Button, Form, Input, Segmented, Select, Space, Switch, Tooltip, Typography } from "antd";
import { ChevronDown, ChevronRight, KeyRound, RefreshCw } from "lucide-react";
import type { ConnectionPayload, SiteCertsCertRecord } from "../../../../types";
import { usePanelData } from "../../../../hooks/usePanelData";
import { ScopedModal } from "../../../../utils/tabScopedModal";
import { defaultTag, names, newInbound, newUser, protocols, securityOf, validateInbound, type Inbound, type Security } from "./model";
import { inboundWarnings, socketListener } from "./warnings";
import { defaultServerName, newPrivateKey, newReality, newShortId, normalizeReality, type RealitySettings } from "./reality";
import styles from "./Xray.module.css";

type Props = {
  locked: boolean;
  connection: ConnectionPayload;
  rows: Inbound[];
  index: number;
  close: () => void;
  save: (value: Inbound) => void;
};

const cloudflare = { target: "104.16.124.96:443", serverNames: ["www.cloudflare.com"] };
type Mode = "custom" | "cloudflare";

function initialMode(reality?: RealitySettings): Mode {
  return reality?.target === cloudflare.target && reality.serverNames.length === 1
    && reality.serverNames[0] === cloudflare.serverNames[0] ? "cloudflare" : "custom";
}

function RealityKeys({ value, change }: { value: RealitySettings; change: (value: RealitySettings) => void }) {
  const { message } = App.useApp();
  return <>
    <Form.Item label="Short ID" tooltip={tr("每个 ID 为 0 至 16 位偶数长度的十六进制字符。多个 ID 用逗号分隔，分享时使用第一个。")}>
      <Space.Compact block>
        <Input aria-label="Short ID" autoComplete="off" spellCheck={false} value={value.shortIds.join(",")}
          onChange={e => change({ ...value, shortIds: e.target.value.split(/[,，]/) })} />
        <Tooltip title={tr("用一个新的 Short ID 替换当前列表")}>
          <Button aria-label={tr("重新生成 Short ID")} icon={<RefreshCw size={14} />}
            onClick={() => change({ ...value, shortIds: [newShortId()] })} />
        </Tooltip>
      </Space.Compact>
    </Form.Item>
    <Form.Item label={tr("X25519 密钥")} tooltip={tr("在本机生成。私钥保存在服务端配置中，客户端只使用对应的公钥。")}>
      <Space><KeyRound size={15} />{tr("已生成")}
        <Tooltip title={tr("应用后需重新分发连接链接")}>
          <Button type="link" onClick={() => {
            change({ ...value, privateKey: newPrivateKey() });
            message.success(tr("已生成新密钥，应用后请重新分享连接参数"));
          }}>{tr("更换密钥")}</Button>
        </Tooltip>
      </Space>
    </Form.Item>
  </>;
}

export function InboundForm({ connection, rows, index, close, save, locked }: Props) {
  const creating = index < 0;
  const [row, set] = useState(() => rows[index] ?? newInbound(rows));
  const [webSocket, setWebSocket] = useState(!!row.path);
  const [username, setUsername] = useState("");
  const [firstId] = useState(() => crypto.randomUUID());
  const [showError, setShowError] = useState(false);
  const feedback = useRef<HTMLDivElement>(null);
  const [keysOpen, setKeysOpen] = useState(false);
  const [mode, setMode] = useState(() => initialMode(row.reality));
  const [customSecurity, setCustomSecurity] = useState(() => securityOf(row));
  // Overlay the preset so switching back restores even unfinished custom input.
  const security = mode === "cloudflare" ? "reality" : customSecurity;
  const reality = mode === "cloudflare" && row.reality ? { ...row.reality, ...cloudflare } : row.reality;
  const [selectedVision, setVision] = useState<boolean | undefined>(creating ? undefined : !!row.vision);
  const vision = selectedVision ?? (security === "reality");
  const socks = row.protocol === "socks";
  const hasFirstUser = creating && !(socks && row.anonymous) && !!username.trim();
  const certs = usePanelData(security === "tls" ? connection : undefined, useCallback(() =>
    invoke<SiteCertsCertRecord[]>("site_certs_cert_list", { request: { connection } }), [connection]));
  const eligible = certs.data?.filter(c => c.certType !== "external") ?? [];
  function update(patch: Partial<Inbound>) {
    setShowError(false);
    set({ ...row, ...patch });
  }
  function selectSecurity(value: Security) {
    setMode("custom");
    setCustomSecurity(value);
    setShowError(false);
    if (value === "reality" && !row.reality) update({ reality: newReality() });
  }
  function selectMode(value: Mode) {
    if (webSocket || locked) return;
    setMode(value);
    setShowError(false);
    if (value === "cloudflare" && !row.reality) update({ reality: newReality() });
  }
  function editReality(value: RealitySettings) {
    setMode("custom");
    setCustomSecurity("reality");
    update({ reality: value });
  }
  const autoTag = defaultTag(row, rows);
  const draft: Inbound = {
    ...row, tag: row.tag.trim() || autoTag, listen: row.listen.trim(),
    port: socketListener(row.listen.trim()) && row.port === "" ? 0 : row.port,
    path: webSocket ? row.path || "/" : "",
    cert: security === "tls" ? row.cert : "", host: security === "tls" ? row.host.trim() : "",
    tls: security === "tls" && !row.cert ? true : undefined,
    reality: security === "reality" && reality ? normalizeReality(reality) : undefined,
    vision: row.protocol === "vless" && vision ? true : undefined,
    anonymous: socks && row.anonymous ? true : undefined,
    clientKey: rows[index]?.protocol === row.protocol ? row.clientKey : undefined,
    users: hasFirstUser ? [newUser(username, row.protocol, firstId)] : row.users,
  };
  const warnings = inboundWarnings(draft, rows, index, connection.host);
  if (draft.cert && !certs.loading && !certs.error) {
    const cert = eligible.find(c => c.name === draft.cert);
    const host = draft.host.toLowerCase();
    if (!cert) warnings.push(tr("未找到托管证书。请检查证书是否仍然可用。"));
    else if (!host || !cert.hosts.some(s => {
      const domain = s.toLowerCase();
      return domain === host || (domain.startsWith("*.") && host.includes(".") && domain.slice(1) === host.slice(host.indexOf(".")));
    })) warnings.push(tr("连接域名为空或与证书不匹配，客户端可能无法验证证书。"));
  }
  const error = showError && validateInbound(draft, rows, index);
  function submit() {
    if (locked) return;
    if (validateInbound(draft, rows, index)) {
      setShowError(true);
      requestAnimationFrame(() => feedback.current?.scrollIntoView({ block: "nearest" }));
      return;
    }
    save(draft);
  }
  const visionSwitch = row.protocol === "vless" && <Tooltip title={tr("对该入站的所有用户生效，需要客户端支持 Vision。")}>
    <Space>XTLS Vision<Switch aria-label="Vision" checked={vision} onChange={setVision} /></Space>
  </Tooltip>;
  return <ScopedModal open centered classNames={{ body: styles.formBody }} title={creating ? tr("新增入站") : tr("编辑入站")} width={630} onCancel={close} onOk={submit}
    okText={tr("保存到草稿")} okButtonProps={{ disabled: locked }} cancelText={tr("取消")} mask={{ closable: false }}>
    <Form layout="vertical" className={styles.form} requiredMark={false} autoComplete="off">
      <div className={styles.listener}>
        <Form.Item label={tr("入站名称")} htmlFor="xray-tag" tooltip={tr("留空时按协议和端口自动命名。")}>
          <Input id="xray-tag" autoFocus autoComplete="off" value={row.tag} placeholder={autoTag} onChange={e => update({ tag: e.target.value })} />
        </Form.Item>
        <Form.Item label={tr("协议")}>
          <Select aria-label={tr("协议")} value={row.protocol} options={protocols.map(p => ({ value: p, label: names[p] }))}
            onChange={protocol => update({ protocol })} />
        </Form.Item>
        <Form.Item label={tr("监听地址")} tooltip={tr("可选择常用地址或输入服务器上的 IP、Unix 套接字路径。留空时 Xray 监听所有网卡。")}>
          <AutoComplete aria-label={tr("监听地址")} value={row.listen} onChange={listen => update({ listen })} placeholder={tr("所有网卡")}
            options={[{ value: "127.0.0.1", label: tr("127.0.0.1 · 仅本机") }, { value: "0.0.0.0", label: tr("0.0.0.0 · 所有网卡") },
              { value: "::1", label: tr("::1 · IPv6 本机") }, { value: "::", label: tr(":: · 所有网卡") }]} />
        </Form.Item>
        <Form.Item label={tr("监听端口")} tooltip={tr("支持单端口、范围、逗号分隔的端口和 env:PORT。Unix 套接字忽略此项。")}>
          <Input aria-label={tr("监听端口")} autoComplete="off" value={row.port} disabled={socketListener(draft.listen)}
            onChange={e => update({ port: /^\d+$/.test(e.target.value) ? Number(e.target.value) : e.target.value })} />
        </Form.Item>
      </div>
      <div className={styles.preset}>
        <Typography.Text type="secondary">{tr("配置方式")}</Typography.Text>
        <Segmented<Mode> aria-label={tr("配置方式")} value={mode} disabled={webSocket || locked} onChange={selectMode}
          options={[
            { value: "custom", label: tr("自定义") },
            { value: "cloudflare", label: tr("Cloudflare 预设") },
          ]} />
      </div>
      <div className={styles.transport}>
        <Form.Item label={tr("传输方式")}>
          <Select aria-label={tr("传输方式")} value={webSocket ? "ws" : "tcp"}
            options={[{ value: "tcp", label: "TCP" }, { value: "ws", label: "WebSocket", disabled: security === "reality" }]}
            onChange={value => {
              setWebSocket(value === "ws");
              setShowError(false);
              if (value === "ws" && !row.path) update({ path: "/" });
            }} />
        </Form.Item>
        <Form.Item label={tr("传输安全")}>
          <Select aria-label={tr("传输安全")} value={security} onChange={selectSecurity}
            options={[{ value: "none", label: tr("无（none）") }, { value: "tls", label: "TLS" },
              { value: "reality", label: "REALITY", disabled: webSocket }]} />
        </Form.Item>
      </div>
      {security === "tls" && <>
        <Form.Item label={tr("TLS 证书")}>
          <Select aria-label={tr("TLS 证书")} loading={certs.loading} allowClear value={row.cert || undefined} placeholder={tr("选择托管证书")}
            options={eligible.map(c => ({ value: c.name, label: c.name }))}
            onChange={cert => update({ cert: cert ?? "", host: eligible.find(c => c.name === cert)?.hosts.find(h => !h.includes("*")) ?? row.host })} />
        </Form.Item>
        <Form.Item label={tr("连接域名")}>
          <Input aria-label={tr("连接域名")} autoComplete="off" value={row.host} onChange={e => update({ host: e.target.value })} />
        </Form.Item>
      </>}
      {security === "reality" && reality && <>
        <Form.Item label={tr("目标地址")} tooltip={tr("填写允许转发且支持 TLS 1.3 的站点，默认端口为 443。不要指向当前入站。")}>
          <Input aria-label={tr("目标地址")} autoComplete="off" placeholder="example.com:443" value={reality.target}
            onChange={e => editReality({ ...reality, target: e.target.value })} />
        </Form.Item>
        <Form.Item label={tr("服务器名称（SNI）")} tooltip={tr("填写目标站点支持的域名。多个名称用逗号分隔，分享时使用第一个。")}>
          <Input aria-label={tr("服务器名称（SNI）")} autoComplete="off" placeholder={defaultServerName(reality.target) || tr("例如 example.com")}
            value={reality.serverNames.join(",")} onChange={e => editReality({ ...reality, serverNames: e.target.value.split(/[,，]/) })} />
        </Form.Item>
      </>}
      {webSocket && <Form.Item label={tr("WebSocket 路径")}>
        <Input aria-label={tr("WebSocket 路径")} autoComplete="off" placeholder="/" value={row.path} onChange={e => update({ path: e.target.value })} />
      </Form.Item>}
      {socks && <Form.Item label={tr("SOCKS 认证")}>
        <Select aria-label={tr("SOCKS 认证")} value={row.anonymous ? "noauth" : "password"}
          options={[{ value: "password", label: tr("用户名和密码") }, { value: "noauth", label: tr("无需认证") }]}
          onChange={auth => update({ anonymous: auth === "noauth" ? true : undefined })} />
      </Form.Item>}
      {creating && !draft.anonymous && <Form.Item label={tr("首个用户")} tooltip={tr("填写名称后自动生成凭据，也可稍后添加用户。")}>
        <Input aria-label={tr("首个用户")} autoComplete="off" value={username} placeholder={tr("可选，留空暂不添加用户")} onChange={e => { setUsername(e.target.value); setShowError(false); }} />
      </Form.Item>}
      {security === "reality" && row.reality ? <>
        <div className={styles.keyBar}>
          <Button type="text" aria-expanded={keysOpen} onClick={() => setKeysOpen(!keysOpen)}
            icon={keysOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}>{tr("密钥与 Short ID")}</Button>
          {visionSwitch}
        </div>
        {keysOpen && <RealityKeys value={row.reality} change={next => update({ reality: next })} />}
      </> : visionSwitch && <Form.Item label={tr("流控")}>{visionSwitch}</Form.Item>}
    </Form>
    <Space orientation="vertical" className={styles.feedback}>
      {webSocket && <Typography.Text type="secondary">{tr("WebSocket 不支持 REALITY。要使用 Cloudflare 预设，请先切换至 TCP。")}</Typography.Text>}
      {security === "tls" && <Typography.Text type="secondary">{tr("请在「证书/网站」中管理证书，续期后需重启 Xray。")}</Typography.Text>}
      {!creating && rows[index].protocol !== row.protocol && <Alert type="warning" showIcon title={tr("更改协议会保留用户和原凭据。请检查新协议是否接受这些凭据，并更新客户端配置。")} />}
      {warnings.map(title => <Alert key={title} type="warning" showIcon title={title} />)}
      {Number(row.port) > 0 && Number(row.port) < 1024 && !socketListener(draft.listen) && <Alert type="warning" showIcon title={tr("部分服务器不允许普通服务使用低于 1024 的端口，建议改用高位端口。")} />}
      {security === "tls" && certs.error && <Alert type="warning" showIcon title={certs.error} />}
      {error && <div ref={feedback}><Alert type="error" showIcon title={error} /></div>}
    </Space>
  </ScopedModal>;
}
