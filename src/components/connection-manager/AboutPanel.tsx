import { localizeMessage, tr } from "../../i18n";
import { getVersion } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Alert, App, Button } from "antd";
import { BookOpen, History, RefreshCw, RotateCw, Star } from "lucide-react";
import type { AppUpdate, UpdateState } from "../../hooks/useAppUpdate";
import { usePanelData } from "../../hooks/usePanelData";
import { appErrorMessage } from "../../utils/errors";
import { ProgressTrack, TaskProgress } from "../TaskProgress";
import { SettingsPage } from "./SettingsLayout";

const repository = "https://github.com/qiweiff/star-ssh";
const releases = `${repository}/releases`;

function updateNotice(update: UpdateState) {
  switch (update.status) {
    case "idle": return tr("检查更新后将自动下载新版本，安装前会请你确认。");
    case "manual": return tr("此构建仅支持手动检查版本。正式安装版支持自动更新。");
    case "checking": return tr("正在从 GitHub 获取最新版本…");
    case "unpublished": return tr("GitHub 上暂未发布正式版更新清单。");
    case "current": return tr("当前已是最新版本。");
    case "available": return tr("发现正式版 v{0}。此构建不支持自动安装。", update.version);
    case "downloading": {
      const { retry, resumed, percent, version } = update;
      if (retry) return tr("{0}，{1} 秒后自动重试（{2}/{3}）", localizeMessage(retry.reason), retry.seconds, retry.attempt, retry.limit);
      if (percent === 100) return tr("正在验证安装包签名…");
      return tr("正在{0} StarSSH v{1}…", resumed ? tr("续传") : tr("下载"), version);
    }
    case "ready": return tr("v{0} 已下载并通过签名验证，可以安装了。", update.version);
    case "installing": return tr("正在安装 v{0}，安装完成后将自动重启。", update.version);
    case "error": return update.message;
  }
}

function checkLabel(update: UpdateState) {
  switch (update.status) {
    case "checking": return tr("检查中…");
    case "downloading":
      if (update.retry) return tr("重试中…");
      if (update.percent === 100) return tr("验证中…");
      return update.resumed ? tr("续传中…") : tr("下载中…");
    case "installing": return tr("安装中…");
    default: return tr("检查更新");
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
    <SettingsPage section="about" bodyClassName="connection-manager-about">
      <div className="about-card">
        <div className="about-overview">
          <div className="about-product">
            <img src="/star-ssh.svg" alt="" width={48} height={48} />
            <div>
              <h2>StarSSH</h2>
              <span className="about-version">
                {tr("版本")} <strong>{version.data ? `v${version.data}` : version.error ? tr("读取失败") : "…"}</strong>
              </span>
            </div>
          </div>
          <div className="about-support">
            {tr("如果 StarSSH 对你有帮助，")}<br />{tr("欢迎在 GitHub 上点个 Star！")}
          </div>
          <div className="about-actions">
            <Button color="primary" variant="filled" icon={<Star size={15} fill="currentColor" />} onClick={() => openLink(repository)}>
              GitHub
            </Button>
            <Button icon={<BookOpen size={15} />} onClick={() => openLink(`${repository}/blob/main/README.md`)}>
              {tr("使用文档")}
            </Button>
            <Button icon={<History size={15} />} onClick={() => openLink(releases)}>
              {tr("更新日志")}
            </Button>
            {update.status === "ready" ? (
              <Button type="primary" icon={<RotateCw size={15} />} onClick={updater.confirm}>
                {tr("安装并重启")}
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
            ? <TaskProgress label={tr("下载进度")} percent={update.percent} />
            : (update.status === "downloading" && !update.retry) || update.status === "installing"
              ? <ProgressTrack label={updateNotice(update)} /> : undefined}
        />
      </div>
    </SettingsPage>
  );
}
