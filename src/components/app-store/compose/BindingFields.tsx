import { tr } from "../../../i18n";
import { Alert, Input, InputNumber, Segmented, Typography } from "antd";
import { Boxes, Globe2, LockKeyhole, Monitor, Network } from "lucide-react";
import { bindingFromDraft, bindingHost, bindingLabels, containerAddress, externalBinding, type BindingDraft } from "./binding";
import { registrationWarning, syncId } from "./model";
import css from "./Compose.module.css";

const options = () => [
  { value: "local", label: bindingLabels.local, icon: <Monitor size={15} /> },
  { value: "all", label: bindingLabels.all, icon: <Globe2 size={15} /> },
  { value: "ip", label: bindingLabels.ip, icon: <Network size={15} /> },
  { value: "none", label: bindingLabels.none, icon: <Boxes size={15} /> },
] satisfies { value: BindingDraft["mode"]; label: string; icon: React.ReactNode }[];

type Props = {
  id: string;
  port: number;
  value: BindingDraft;
  onChange: (value: BindingDraft) => void;
  disabled?: boolean;
  database?: boolean;
};

export function BindingFields({ id, port, value, onChange, disabled, database }: Props) {
  const { mode, ip } = value;
  const sync = id === syncId;
  const external = externalBinding(value);
  const badIP = mode === "ip" && !!ip && !bindingFromDraft({ ...value, port: 1 });
  const badPort = !value.port || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535;
  const warning = external
    ? database ? tr("其他设备可能直接访问数据库。请限制来源并配置传输保护，或改用仅本机和 SSH 隧道。")
      : sync ? tr("同步服务开放注册。其他设备可能通过明文 HTTP 访问，请限制来源并使用 HTTPS。")
      : tr("其他设备可能通过 HTTP 直接访问此服务，请检查防火墙和访问权限。")
    : sync ? registrationWarning() : "";
  return <>
    <div className={css.field}>
      <Typography.Text strong>{tr("监听方式")}</Typography.Text>
      <Segmented<BindingDraft["mode"]> block className={css.modes} aria-label={tr("监听方式")} options={options()}
        value={mode} disabled={disabled} onChange={mode => onChange({ ...value, mode })} />
    </div>
    {mode === "none" ? <div className={css.recipe}>
      <Typography.Text strong>{tr("仅容器网络访问")}</Typography.Text>
      <Typography.Text type="secondary">{tr("同一 Docker 网络中的容器可通过 {0} 访问，服务器不开放端口。", containerAddress(port))}</Typography.Text>
    </div> : <div className={css.field}>
      <div className={css.address}>
        <div className={css.field}>
          <label htmlFor={id + "-ip"}>{tr("监听地址")}</label>
          {mode === "ip"
            ? <Input id={id + "-ip"} autoComplete="off" disabled={disabled} value={ip} status={badIP ? "error" : undefined}
                placeholder={tr("服务器的 IPv4 或 IPv6 地址")} onChange={e => onChange({ ...value, ip: e.target.value })} />
            : <Input id={id + "-ip"} readOnly prefix={<LockKeyhole size={14} />} value={bindingHost(mode)} />}
        </div>
        <div className={css.field}>
          <label htmlFor={id + "-port"}>{tr("服务器端口")}</label>
          <InputNumber id={id + "-port"} min={1} max={65535} disabled={disabled} value={value.port}
            onChange={port => onChange({ ...value, port })} status={badPort ? "error" : undefined} className={css.port} />
        </div>
      </div>
      <Typography.Text type={badIP || badPort ? "danger" : "secondary"}>
        {badIP ? tr("请输入有效的单个 IP 地址，不含端口、掩码或方括号。") : badPort ? tr("请输入 1 到 65535 之间的整数端口。") :
          mode === "local" ? database ? tr("仅限服务器本机访问。安装后可一键开启 SSH 隧道，在电脑上连接数据库。") : tr("仅限服务器本机访问，适合通过 Nginx 配置 HTTPS。") :
          mode === "all" ? tr("监听服务器的所有 IPv4 网卡，包括公网和内网。") :
          tr("填写这台服务器已有的网卡地址，例如内网或 VPN 地址。")}
      </Typography.Text>
    </div>}
    {warning && <Alert type="warning" showIcon title={warning} />}
  </>;
}
