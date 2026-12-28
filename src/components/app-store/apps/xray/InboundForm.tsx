import { useCallback, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Alert, App, Button, Form, Input, InputNumber, Select, Space, Switch, Tooltip, Typography } from "antd";
import { KeyRound, RefreshCw } from "lucide-react";
import type { ConnectionPayload, SiteCertsCertRecord } from "../../../../types";
import { usePanelData } from "../../../../hooks/usePanelData";
import { ScopedModal } from "../../../../utils/tabScopedModal";
import { exposureWarning, names, newInbound, newUser, protocols, securityOf, validateInbound, type Inbound, type Security } from "./model";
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

function RealityFields({ value, change }: { value: RealitySettings; change: (value: RealitySettings) => void }) {
  const { message } = App.useApp();
  return <>
    <Form.Item label="目标地址" tooltip="填写允许转发且支持 TLS 1.3 的站点。域名可省略端口，默认使用 443。">
      <Input aria-label="目标地址" autoComplete="off" placeholder="example.com:443" value={value.target}
        onChange={e => change({ ...value, target: e.target.value })} />
    </Form.Item>
    <Form.Item label="服务器名称（SNI）" tooltip="填写目标站点支持的域名。多个名称用逗号分隔，分享时使用第一个。">
      <Input aria-label="服务器名称（SNI）" autoComplete="off" placeholder={defaultServerName(value.target) || "例如 example.com"}
        value={value.serverNames.join(",")} onChange={e => change({ ...value, serverNames: e.target.value.split(/[,，]/) })} />
    </Form.Item>
    <Form.Item label="Short ID" tooltip="每个 ID 为 0 至 16 位偶数长度的十六进制字符。多个 ID 用逗号分隔，分享时使用第一个。">
      <Space.Compact block>
        <Input aria-label="Short ID" autoComplete="off" spellCheck={false} value={value.shortIds.join(",")}
          onChange={e => change({ ...value, shortIds: e.target.value.split(/[,，]/) })} />
        <Tooltip title="用一个新的 Short ID 替换当前列表">
          <Button aria-label="重新生成 Short ID" icon={<RefreshCw size={14} />}
            onClick={() => change({ ...value, shortIds: [newShortId()] })} />
        </Tooltip>
      </Space.Compact>
    </Form.Item>
    <Form.Item label="X25519 密钥" tooltip="在本机生成。私钥保存在服务端配置中，客户端只使用对应的公钥。">
      <Space><KeyRound size={15} />已生成
        <Tooltip title="应用后需重新分发连接链接">
          <Button type="link" onClick={() => {
            change({ ...value, privateKey: newPrivateKey() });
            message.success("已生成新密钥，应用后请重新分享连接参数");
          }}>更换密钥</Button>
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
  const [error, setError] = useState("");
  const feedback = useRef<HTMLDivElement>(null);
  function fail(reason: string) {
    setError(reason);
    requestAnimationFrame(() => feedback.current?.scrollIntoView({ block: "nearest" }));
  }
  const [security, setSecurity] = useState(() => securityOf(row));
  const [selectedVision, setVision] = useState<boolean | undefined>(row.vision);
  const vision = selectedVision ?? (security === "reality" && !rows[index]?.reality);
  const canUseVision = row.protocol === "vless" && !webSocket && security !== "none";
  const warning = exposureWarning(row.listen, row.protocol, security);
  const certs = usePanelData(security === "tls" ? connection : undefined, useCallback(() =>
    invoke<SiteCertsCertRecord[]>("site_certs_cert_list", { request: { connection } }), [connection]));
  const eligible = certs.data?.filter(c => c.certType !== "external") ?? [];
  function update(patch: Partial<Inbound>) {
    setError("");
    set({ ...row, ...patch });
  }
  function selectSecurity(value: Security) {
    setSecurity(value);
    setError("");
    if (value === "reality" && !row.reality) update({ reality: newReality() });
  }
  function submit() {
    if (locked) return;
    if (webSocket && !row.path.trim()) return fail("请填写 WebSocket 路径。");
    if (security === "tls" && !row.cert) return fail("请选择 TLS 证书。");
    const final: Inbound = { ...row, tag: row.tag.trim(), path: webSocket ? row.path.trim() : "",
      cert: security === "tls" ? row.cert : "", host: security === "tls" ? row.host.trim() : "",
      reality: security === "reality" && row.reality ? normalizeReality(row.reality) : undefined,
      vision: canUseVision && vision ? true : undefined,
      users: creating ? [newUser(username, row.protocol)] : row.users };
    const validation = validateInbound(final, rows, index);
    if (validation) return fail(validation);
    if (final.cert) {
      const cert = eligible.find(c => c.name === final.cert);
      if (!cert) return fail("未找到托管证书，请在「证书/网站」检查证书。");
      const host = final.host.toLowerCase();
      if (!cert.hosts.some(s => {
        const domain = s.toLowerCase();
        return domain === host || (domain.startsWith("*.") && host.includes(".") && domain.slice(1) === host.slice(host.indexOf(".")));
      })) return fail("连接域名不在所选证书的域名范围内。");
    }
    save(final);
  }
  return <ScopedModal open centered classNames={{ body: styles.formBody }} title={creating ? "新增入站" : "编辑入站"} width={630} onCancel={close} onOk={submit}
    okText="保存到草稿" okButtonProps={{ disabled: locked }} cancelText="取消" mask={{ closable: false }}>
    <Form layout="vertical" className={styles.form} requiredMark={false} autoComplete="off">
      <Form.Item label="入站名称" htmlFor="xray-tag">
        <Input id="xray-tag" autoFocus autoComplete="off" maxLength={48} value={row.tag} placeholder="例如 办公入口" onChange={e => update({ tag: e.target.value })} />
      </Form.Item>
      <Form.Item label="协议">
        <Select aria-label="协议" value={row.protocol} disabled={!creating} options={protocols.map(p => ({ value: p, label: names[p] }))}
          onChange={protocol => update({ protocol })} />
      </Form.Item>
      <Form.Item label="监听地址">
        <Select aria-label="监听地址" value={row.listen} onChange={listen => update({ listen })}
          options={[{ value: "127.0.0.1", label: "127.0.0.1 · 仅本机" }, { value: "0.0.0.0", label: "0.0.0.0 · 所有网卡" }]} />
      </Form.Item>
      <Form.Item label="监听端口">
        <InputNumber aria-label="监听端口" autoComplete="off" value={row.port || null} min={1} max={65535} precision={0}
          style={{ width: "100%" }} onChange={value => update({ port: value ?? 0 })} />
      </Form.Item>
      <Form.Item label="传输方式">
        <Select aria-label="传输方式" value={webSocket ? "ws" : "tcp"}
          options={[{ value: "tcp", label: "TCP" }, { value: "ws", label: "WebSocket", disabled: security === "reality" }]}
          onChange={value => {
            setWebSocket(value === "ws");
            setError("");
            if (value === "ws" && !row.path) update({ path: "/" });
          }} />
      </Form.Item>
      <Form.Item label="传输安全">
        <Select aria-label="传输安全" value={security} onChange={selectSecurity}
          options={[{ value: "none", label: "无（none）" }, { value: "tls", label: "TLS" },
            { value: "reality", label: "REALITY", disabled: webSocket }]} />
      </Form.Item>
      {security === "tls" && <>
        <Form.Item label="TLS 证书">
          <Select aria-label="TLS 证书" loading={certs.loading} value={row.cert || undefined} placeholder="选择托管证书"
            options={eligible.map(c => ({ value: c.name, label: c.name }))}
            onChange={cert => update({ cert, host: eligible.find(c => c.name === cert)?.hosts.find(h => !h.includes("*")) ?? "" })} />
        </Form.Item>
        <Form.Item label="连接域名">
          <Input aria-label="连接域名" autoComplete="off" maxLength={253} value={row.host} onChange={e => update({ host: e.target.value })} />
        </Form.Item>
      </>}
      {security === "reality" && row.reality && <RealityFields value={row.reality} change={reality => update({ reality })} />}
      {webSocket && <Form.Item label="WebSocket 路径">
        <Input aria-label="WebSocket 路径" autoComplete="off" maxLength={128} value={row.path} onChange={e => update({ path: e.target.value })} />
      </Form.Item>}
      {creating && <Form.Item label="首个用户" tooltip="只需填写名称，登录凭据会自动生成。">
        <Input aria-label="首个用户" autoComplete="off" maxLength={48} value={username} placeholder="例如 工作电脑" onChange={e => { setUsername(e.target.value); setError(""); }} />
      </Form.Item>}
      {canUseVision && <Form.Item label="流控" tooltip="对该入站的所有用户生效，需要客户端支持 Vision。">
        <Space><Switch aria-label="Vision" checked={vision} onChange={setVision} />XTLS Vision</Space>
      </Form.Item>}
    </Form>
    <Space orientation="vertical">
      {webSocket && <Typography.Text type="secondary">WebSocket 不支持 REALITY。要使用 REALITY，请先切换至 TCP。</Typography.Text>}
      {security === "tls" && <Typography.Text type="secondary">请在「证书/网站」中管理证书，续期后需重启 Xray。</Typography.Text>}
      {warning && <Alert type="warning" showIcon title={warning} />}
      {row.port > 0 && row.port < 1024 && <Alert type="warning" showIcon title="部分服务器不允许普通服务使用低于 1024 的端口，建议改用高位端口。" />}
      {security === "tls" && certs.error && <Alert type="warning" showIcon title={certs.error} />}
      {error && <div ref={feedback}><Alert type="error" showIcon title={error} /></div>}
    </Space>
  </ScopedModal>;
}
