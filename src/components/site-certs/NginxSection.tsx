import { localizeMessage, tr } from "../../i18n";
import { Alert, Button, Space, Tag, Tooltip, Typography } from "antd";
import {
  Clipboard,
  Download,
  Play,
  Power,
  RotateCcw,
  ServerCog,
  Square,
  Timer,
} from "lucide-react";
import type { SiteCertsNginxStatus } from "../../types";
import type { NginxAction } from "./types";
import { nginxSourceLabels } from "./NginxInstaller";
import { SiteCertMeta } from "./shared";
import { copyTextToClipboard } from "../../utils/clipboard";

const nginxStartCommand = "/var/lib/star-ssh/star-ssh-helper site-certs nginx start";

type NginxSectionProps = {
  action: string | null;
  status: SiteCertsNginxStatus | null;
  installed: boolean;
  running: boolean;
  onInstall: () => void;
  onControl: (action: NginxAction) => void;
};

export function NginxSection({
  status,
  installed,
  running,
  action,
  onInstall,
  onControl,
}: NginxSectionProps) {
  const version = status?.version?.replace(/^nginx\//, "");
  const source = status?.source && nginxSourceLabels[status.source];
  const canStartService = installed && Boolean(status?.bootMethod);
  return (
    <section className="site-certs-card">
      <div className="site-certs-card-header">
        <div className="site-certs-card-icon">
          <ServerCog size={18} />
        </div>
        <div>
          <Typography.Title level={5}>nginx</Typography.Title>
          <Typography.Text type="secondary">
            {tr("由 StarSSH 独立管理，保留系统原有的 Nginx 配置和服务。")}
          </Typography.Text>
        </div>
        <Space size={6}>
          <Tag color={nginxStatusColor(status, running, installed)}>
            {nginxStatusLabel(status, running, installed)}
          </Tag>
          {status?.bootEnabled ? <Tag color="warning">{tr("开机自启")}</Tag> : null}
        </Space>
      </div>

      <div className="site-certs-meta-grid">
        <SiteCertMeta
          label={tr("安装目录")}
          value={status?.rootPath || "-"}
        />
        <SiteCertMeta label={tr("版本")} value={[version, source].filter(Boolean).join(" · ") || "-"} />
        <SiteCertMeta
          label="PID"
          value={status?.pid ? String(status.pid) : "-"}
        />
        <SiteCertMeta
          label={tr("实际监听端口")}
          value={nginxPortsLabel(status)}
        />
        <SiteCertMeta label={tr("二进制")} value={status?.binPath || "-"} />
        <SiteCertMeta label={tr("配置")} value={status?.configPath || "-"} />
        <SiteCertMeta label={tr("开机启动")} value={nginxBootLabel(status)} />
      </div>

      {status?.listenerWarning && (
        <Alert type="warning" showIcon title={localizeMessage(status.listenerWarning)} />
      )}

      {canStartService ? (
        <div className="site-certs-command">
          <div>
            <span>{tr("启动命令")}</span>
            <code>{nginxStartCommand}</code>
          </div>
          <Tooltip title={tr("复制命令")}>
            <Button
              size="small"
              aria-label={tr("复制启动命令")}
              icon={<Clipboard size={14} />}
              onClick={() => void copyTextToClipboard(nginxStartCommand)}
            />
          </Tooltip>
        </div>
      ) : null}

      {status?.errorLog ? (
        <div>
          <Typography.Text type="secondary">{tr("最近的错误日志")}</Typography.Text>
          <pre className="site-certs-log">{status.errorLog}</pre>
        </div>
      ) : null}

      <Space wrap>
        <Button
          type="primary"
          icon={<Download size={15} />}
          disabled={Boolean(action)}
          loading={action === "install"}
          onClick={onInstall}
        >
          {installed ? tr("切换版本") : tr("安装 Nginx")}
        </Button>
        <Button
          icon={<Play size={15} />}
          disabled={!canStartService || running}
          loading={action === "start"}
          onClick={() => onControl("start")}
        >
          {tr("启动")}
        </Button>
        <Button
          icon={<Square size={14} />}
          disabled={!installed || !running}
          loading={action === "stop"}
          onClick={() => onControl("stop")}
        >
          {tr("停止")}
        </Button>
        <Button
          icon={<RotateCcw size={15} />}
          disabled={!canStartService}
          loading={action === "restart"}
          onClick={() => onControl("restart")}
        >
          {tr("重启")}
        </Button>
        <Button
          disabled={!installed || !running}
          loading={action === "reload"}
          onClick={() => onControl("reload")}
        >
          {tr("重载")}
        </Button>
        <Tooltip title={tr("使用远端的 systemd 或 OpenRC 管理开机启动")}>
          <span>
            <Button
              icon={<Timer size={15} />}
              disabled={!status?.bootMethod || (!installed && !status.bootEnabled)}
              loading={action === "enable-boot" || action === "disable-boot"}
              onClick={() =>
                onControl(status?.bootEnabled ? "disable-boot" : "enable-boot")
              }
            >
              {status?.bootEnabled ? tr("取消开机启动") : tr("加入开机启动")}
            </Button>
          </span>
        </Tooltip>
        <Button
          danger
          icon={<Power size={15} />}
          disabled={!installed}
          loading={action === "uninstall"}
          onClick={() => onControl("uninstall")}
        >
          {tr("删除")}
        </Button>
      </Space>
    </section>
  );
}

function nginxPortsLabel(status: SiteCertsNginxStatus | null) {
  if (!status?.installed) return "-";
  if (!status.running) return tr("未运行");
  if (status.portsUnavailable) return tr("暂时无法读取");
  return status.ports.join(", ") || tr("无");
}

function nginxStatusLabel(
  status: SiteCertsNginxStatus | null,
  running: boolean,
  installed: boolean,
) {
  if (!status) {
    return tr("未知");
  }
  if (running) {
    return tr("运行中");
  }
  if (installed) {
    return tr("已安装");
  }
  return tr("未安装");
}

function nginxStatusColor(
  status: SiteCertsNginxStatus | null,
  running: boolean,
  installed: boolean,
) {
  if (!status) {
    return "default";
  }
  if (running) {
    return "success";
  }
  if (installed) {
    return "processing";
  }
  return "default";
}

function nginxBootLabel(status: SiteCertsNginxStatus | null) {
  if (!status) {
    return "-";
  }
  if (!status.bootMethod) {
    return tr("未检测到 systemd 或 OpenRC");
  }
  const manager = status.bootMethod === "openrc" ? "OpenRC" : "systemd";
  return `${status.bootEnabled ? tr("已启用") : tr("未启用")} (${manager})`;
}
