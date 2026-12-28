import { useCallback, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Alert, Form, Input, InputNumber, Select, Space, Typography } from "antd";
import type { ConnectionPayload, SiteCertsCertRecord } from "../../../../types";
import { usePanelData } from "../../../../hooks/usePanelData";
import { ScopedModal } from "../../../../utils/tabScopedModal";
import { names, newInbound, newUser, protocols, validateInbound, type Inbound, type Protocol } from "./model";
import styles from "./Xray.module.css";

type Props = {
  locked: boolean;
  connection: ConnectionPayload;
  rows: Inbound[];
  index: number;
  close: () => void;
  save: (value: Inbound) => void;
};

export function InboundForm({ connection, rows, index, close, save, locked }: Props) {
  const creating = index < 0;
  const [row, set] = useState(() => rows[index] ?? newInbound(rows));
  const [webSocket, setWebSocket] = useState(!!row.path);
  const [username, setUsername] = useState("");
  const [error, setError] = useState("");
  const local = row.protocol === "socks";
  const certs = usePanelData(connection, useCallback(() =>
    invoke<SiteCertsCertRecord[]>("site_certs_cert_list", { request: { connection } }), [connection]));
  const eligible = certs.data?.filter(c => c.certType !== "external") ?? [];
  function update(patch: Partial<Inbound>) {
    setError("");
    set({ ...row, ...patch });
  }
  function submit() {
    if (locked) return;
    if (webSocket && !row.path.trim()) return setError("请填写 WebSocket 路径。");
    const final = { ...row, tag: row.tag.trim(), host: row.host.trim(), path: row.path.trim(),
      users: creating ? [newUser(username, row.protocol)] : row.users };
    const validation = validateInbound(final, rows, index);
    if (validation) return setError(validation);
    if (final.cert) {
      const cert = eligible.find(c => c.name === final.cert);
      if (!cert) return setError("未找到托管证书，请在「证书/网站」检查证书。");
      const host = final.host.toLowerCase();
      if (!cert.hosts.some(s => {
        const domain = s.toLowerCase();
        return domain === host || (domain.startsWith("*.") && host.includes(".") && domain.slice(1) === host.slice(host.indexOf(".")));
      })) return setError("连接域名不在所选证书的域名范围内。");
    }
    save(final);
  }
  return <ScopedModal open title={creating ? "新增入站" : "编辑入站"} width={630} onCancel={close} onOk={submit}
    okText="保存到草稿" okButtonProps={{ disabled: locked }} cancelText="取消" mask={{ closable: false }}>
    <Form layout="vertical" className={styles.form} requiredMark={false}>
      <Form.Item label="入站名称" htmlFor="xray-tag">
        <Input id="xray-tag" autoFocus maxLength={48} value={row.tag} placeholder="例如 办公入口" onChange={e => update({ tag: e.target.value })} />
      </Form.Item>
      <Form.Item label="协议">
        <Select aria-label="协议" value={row.protocol} disabled={!creating} options={protocols.map(p => ({ value: p, label: names[p] }))}
          onChange={(protocol: Protocol) => {
            if (protocol === "socks") setWebSocket(false);
            update(protocol === "socks" ? { protocol, listen: "127.0.0.1", path: "", cert: "", host: "" } : { protocol });
          }} />
      </Form.Item>
      <Form.Item label="监听地址">
        <Select aria-label="监听地址" value={row.listen} disabled={local} onChange={listen => update({ listen })}
          options={[{ value: "127.0.0.1", label: "127.0.0.1 · 仅本机" }, { value: "0.0.0.0", label: "0.0.0.0 · 全部 IPv4" }]} />
      </Form.Item>
      <Form.Item label="监听端口">
        <InputNumber aria-label="监听端口" value={row.port || null} min={1} max={65535} precision={0}
          style={{ width: "100%" }} onChange={value => update({ port: value ?? 0 })} />
      </Form.Item>
      {!local && <>
        <Form.Item label="传输方式">
          <Select aria-label="传输方式" value={webSocket ? "ws" : "tcp"}
            options={[{ value: "tcp", label: "TCP" }, { value: "ws", label: "WebSocket" }]}
            onChange={value => { setWebSocket(value === "ws"); update({ path: value === "ws" ? "/" : "" }); }} />
        </Form.Item>
        <Form.Item label="TLS 证书">
          <Select aria-label="TLS 证书" loading={certs.loading} value={row.cert} placeholder="选择托管证书"
            options={[{ value: "", label: "不使用 TLS", disabled: row.listen !== "127.0.0.1" },
              ...eligible.map(c => ({ value: c.name, label: c.name }))]}
            onChange={cert => update({ cert, host: eligible.find(c => c.name === cert)?.hosts.find(h => !h.includes("*")) ?? "" })} />
        </Form.Item>
        {row.cert && <Form.Item label="连接域名">
          <Input aria-label="连接域名" maxLength={253} value={row.host} onChange={e => update({ host: e.target.value })} />
        </Form.Item>}
        {webSocket && <Form.Item label="WebSocket 路径">
          <Input aria-label="WebSocket 路径" maxLength={128} value={row.path} onChange={e => update({ path: e.target.value })} />
        </Form.Item>}
      </>}
      {creating && <Form.Item label="首个用户">
        <Input aria-label="首个用户" maxLength={48} value={username} placeholder="例如 工作电脑" onChange={e => setUsername(e.target.value)} />
      </Form.Item>}
    </Form>
    <Space orientation="vertical">
      <Typography.Text type="secondary">{local ? "SOCKS 仅监听服务器本机，使用用户名和密码。" :
        "对外监听需要「证书/网站」中的托管证书。证书续期后请重新启动 Xray。"}{creating && "用户凭据自动生成。"}</Typography.Text>
      {row.port > 0 && row.port < 1024 && <Alert type="warning" showIcon title="部分服务器不允许普通服务使用低于 1024 的端口，建议改用高位端口。" />}
      {!local && certs.error && <Alert type="warning" showIcon title={certs.error} />}
      {error && <Alert type="error" showIcon title={error} />}
    </Space>
  </ScopedModal>;
}
