import { tr } from "../../../../i18n";
import { useId, useState } from "react";
import { Alert, Button, Input, Space, Typography } from "antd";
import { ChevronDown, ChevronRight, Shuffle } from "lucide-react";
import { appErrorMessage } from "../../../../utils/errors";
import { useScopedModal } from "../../../../utils/tabScopedModal";
import { newToken, serverConfig, serverForm, type ServerConfig, type ServerForm } from "./model";
import type { EditProps } from "./FrpManager";
import styles from "./Frp.module.css";

type Props = EditProps<ServerConfig> & { dirty: boolean; setDirty: (value: boolean) => void };

export function FrpServer({ config, running, locked, saving, save, dirty, setDirty }: Props) {
  const modal = useScopedModal();
  const tokenId = useId();
  const initial = serverForm(config);
  const [form, setForm] = useState(initial);
  const [more, setMore] = useState(false);
  const [issue, setIssue] = useState("");
  function change(next: ServerForm) {
    setForm(next);
    setDirty(JSON.stringify(next) !== JSON.stringify(initial));
    setIssue("");
  }
  function field(key: keyof ServerForm) {
    return { value: form[key], disabled: locked, onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
      change({ ...form, [key]: e.target.value }) };
  }
  function submit() {
    try {
      const next = serverConfig(form);
      const changed = next.auth.token !== initial.token || next.bindPort !== config?.bindPort;
      const apply = () => save(next).catch(error => setIssue(appErrorMessage(error)));
      if (!running && (!config || !changed)) return void apply();
      modal.confirm({ title: running ? tr("保存配置并重启 frps？") : tr("保存服务端配置？"),
        content: (running ? tr("重启时现有隧道会短暂中断。") : "") + (changed ? tr("请同步修改使用此服务端的客户端连接信息。") : ""),
        okText: running ? tr("保存并重启") : tr("保存配置"), cancelText: tr("取消"), onOk: apply });
    } catch (reason) { setIssue(appErrorMessage(reason)); }
  }
  return <div className={styles.section}>
    <div>
      <div className={styles.heading}>{tr("监听与认证")}</div>
      <Typography.Text type="secondary">{tr("客户端使用相同的通信端口和 Token 连接到此服务端。")}</Typography.Text>
    </div>
    <div className={styles.auth}>
      <label className={styles.field}>{tr("通信端口")}<Input aria-label={tr("通信端口")} inputMode="numeric" {...field("port")} /></label>
      <div className={styles.field}>
        <div className={styles.bar}><label htmlFor={tokenId}>{tr("认证 Token")}</label>
          <Button size="small" type="link" disabled={locked} icon={<Shuffle size={14} />}
            onClick={() => change({ ...form, token: newToken() })}>{tr("重新生成")}</Button>
        </div>
        <Input.Password aria-label={tr("认证 Token")} id={tokenId} autoComplete="new-password" {...field("token")} />
      </div>
    </div>
    <div className={styles.more}>
      <button className={styles.disclosure} aria-expanded={more} onClick={() => setMore(!more)}>
        {more ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        {tr("更多设置")}<span>{tr("HTTP / HTTPS 入口、可用端口范围")}</span>
      </button>
      {more && <>
        <div className={styles.pair}>
          <label className={styles.field}>{tr("HTTP 入口端口")}<Input inputMode="numeric" placeholder={tr("留空关闭")} {...field("http")} /></label>
          <label className={styles.field}>{tr("HTTPS 入口端口")}<Input inputMode="numeric" placeholder={tr("留空关闭")} {...field("https")} /></label>
        </div>
        <label className={styles.field}>{tr("允许的 TCP / UDP 端口")}
          <Input placeholder={tr("例如 6000-6999, 8000")} {...field("allowed")} />
          <Typography.Text type="secondary">{tr("可填写单个端口或范围，用逗号分隔。留空不限制端口。")}</Typography.Text>
        </label>
      </>}
    </div>
    {issue && <Alert type="error" title={issue} showIcon />}
    <Space>
      <Button type="primary" disabled={!dirty || locked} loading={saving} onClick={submit}>
        {running && dirty ? tr("保存并重启") : tr("保存配置")}
      </Button>
      {dirty && <Button type="text" disabled={saving} onClick={() => change(initial)}>{tr("撤销更改")}</Button>}
    </Space>
  </div>;
}
