import { tr } from "../../../i18n";
import type { ReactNode } from "react";
import { Typography } from "antd";
import { Cable } from "lucide-react";
import { containerAddress, endpoint, externalBinding, proxyTarget, type Binding } from "./binding";
import css from "./Compose.module.css";

type Props = {
  binding: Binding;
  containerPort: number;
  network?: string;
  indicator?: ReactNode;
  children?: ReactNode;
};

const hints = {
  get none() { return tr("未映射宿主机端口。容器地址仅在同一 Docker 网络内可用。"); },
  get local() { return tr("宿主机映射仅限服务器本机访问。同一 Docker 网络中的容器可用容器地址连接。"); },
  get all() { return tr("0.0.0.0 表示监听所有 IPv4 网卡。其他设备连接时请使用服务器 IP。"); },
  get ip() { return tr("同一 Docker 网络中的容器可用容器地址连接。其他设备请使用指定 IP 和映射端口。"); },
};

function ConnectionField({ label, value, tooltip, strong }: {
  label: string; value?: string; tooltip: string; strong?: boolean;
}) {
  if (!value) return null;
  return <>
    <dt>{label}</dt>
    <dd><Typography.Text key={value} strong={strong} copyable={{ tooltips: [tooltip, tr("已复制")] }}>{value}</Typography.Text></dd>
  </>;
}

export function ComposeConnectionInfo({ binding, containerPort, network, indicator, children }: Props) {
  const mapped = endpoint(binding);
  const target = proxyTarget(binding);
  const hint = binding.mode === "ip" && !externalBinding(binding) ? hints.local : hints[binding.mode];
  return <section className={css.box}>
    <div className={css.runHeader}>
      <div className={css.heading}><Cable size={17} />{tr("连接信息")}</div>
      {indicator}
    </div>
    <div className={css.recipe}>
      <dl className={css.facts}>
        {target !== mapped && <ConnectionField label={tr("服务器本机")} value={target} tooltip={tr("复制服务器本机地址")} strong />}
        <ConnectionField label={tr("宿主机映射")} value={mapped} tooltip={tr("复制宿主机映射地址")} strong={mapped === target} />
        <ConnectionField label={tr("容器地址")} value={containerAddress(containerPort)} tooltip={tr("复制容器地址")} strong={!mapped} />
        <ConnectionField label={tr("Docker 网络")} value={network?.trim()} tooltip={tr("复制 Docker 网络名称")} />
      </dl>
      <Typography.Text type="secondary">{hint}</Typography.Text>
    </div>
    {children}
  </section>;
}
