import { getVersion } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Alert, App, Button, Progress, Typography } from "antd";
import { BookOpen, History, RefreshCw, RotateCw, Star } from "lucide-react";
import type { AppUpdate, UpdateState } from "../../hooks/useAppUpdate";
import { usePanelData } from "../../hooks/usePanelData";
import { appErrorMessage } from "../../utils/errors";

const repository = "https://github.com/qiweiff/star-ssh";
const releases = `${repository}/releases`;

function updateNotice(update: UpdateState) {
  switch (update.status) {
    case "idle": return "检查更新后将自动下载新版本，安装前会请你确认。";
    case "manual": return "此构建仅支持手动检查版本。正式安装版支持自动更新。";
    case "checking": return "正在从 GitHub 获取最新版本…";
    case "unpublished": return "GitHub 上暂未发布正式版更新清单。";
    case "current": return "当前已是最新版本。";
    case "available": return `发现正式版 v${update.version}。此构建不支持自动安装。`;
    case "downloading": return update.percent === 100 ? "正在验证安装包签名…" : `正在下载 StarSSH v${update.version}…`;
    case "ready": return `v${update.version} 已下载并通过签名验证，可以安装了。`;
    case "installing": return `正在安装 v${update.version}，安装完成后将自动重启。`;
    case "error": return update.message;
  }
}

function checkLabel(update: UpdateState) {
  switch (update.status) {
    case "checking": return "检查中…";
    case "downloading": return update.percent === 100 ? "验证中…" : "下载中…";
    case "installing": return "安装中…";
    default: return "检查更新";
  }
}

export function AboutPanel({ updater }: { updater: AppUpdate }) {
  const { message } = App.useApp();
  const version = usePanelData("app-version", getVersion);
  const update = updater.state;
  const busy = update.status === "checking" || update.status === "downloading" || update.status === "installing";

  function openLink(url: string) {
    void openUrl(url).catch((error) => message.error(appErrorMessage(error)));
  }

  return (
    <section className="connection-manager-about" aria-label="关于">
      <header className="connection-manager-section-header">
        <Typography.Title level={5}>关于</Typography.Title>
        <Typography.Text type="secondary">查看版本信息与更新状态。</Typography.Text>
      </header>
      <div className="about-card">
        <div className="about-overview">
          <div className="about-product">
            <img src="/star-ssh.svg" alt="" width={48} height={48} />
            <div>
              <h2>StarSSH</h2>
              <span className="about-version">
                版本 <strong>{version.data ? `v${version.data}` : version.error ? "读取失败" : "…"}</strong>
              </span>
            </div>
          </div>
          <div className="about-support">
            如果 StarSSH 对你有帮助，<br />欢迎在 GitHub 上点个 Star！
          </div>
          <div className="about-actions">
            <Button color="primary" variant="filled" icon={<Star size={15} fill="currentColor" />} onClick={() => openLink(repository)}>
              GitHub
            </Button>
            <Button icon={<BookOpen size={15} />} onClick={() => openLink(`${repository}/blob/main/README.md`)}>
              使用文档
            </Button>
            <Button icon={<History size={15} />} onClick={() => openLink(releases)}>
              更新日志
            </Button>
            {update.status === "ready" ? (
              <Button type="primary" icon={<RotateCw size={15} />} onClick={updater.confirm}>
                安装并重启
              </Button>
            ) : (
              <Button type="primary" icon={<RefreshCw size={15} />} loading={busy} onClick={updater.check}>
                {checkLabel(update)}
              </Button>
            )}
          </div>
        </div>
        <Alert
          type={update.status === "error" ? "error" : update.status === "current" || update.status === "ready" ? "success" : "info"}
          showIcon
          title={updateNotice(update)}
          description={update.status === "downloading" && update.percent > 0 && update.percent < 100
            ? <Progress percent={update.percent} status="active" size="small" /> : undefined}
        />
      </div>
    </section>
  );
}
