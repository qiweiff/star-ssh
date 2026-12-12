import { useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Alert, App, Button, Tooltip, Typography } from "antd";
import { BookOpen, Download, History, RefreshCw, Star } from "lucide-react";
import { usePanelData } from "../../hooks/usePanelData";
import { appErrorMessage } from "../../utils/errors";

const repository = "https://github.com/qiweiff/star-ssh";
const releases = `${repository}/releases`;

type UpdateResult =
  | { status: "unpublished" | "current" }
  | { status: "available"; version: string };

type UpdateState = UpdateResult | { status: "idle" | "checking" } | { status: "error"; message: string };

function updateNotice(update: UpdateState) {
  switch (update.status) {
    case "idle": return "点击「检查更新」，查看 GitHub 上的最新正式版。";
    case "checking": return "正在从 GitHub 获取最新版本…";
    case "unpublished": return "GitHub 上暂未发布正式版。";
    case "current": return "当前已是最新版本。";
    case "available": return `发现新版本 v${update.version}，可前往 GitHub 下载。`;
    case "error": return update.message;
  }
}

export function AboutPanel() {
  const { message } = App.useApp();
  const version = usePanelData("app-version", getVersion);
  const [update, setUpdate] = useState<UpdateState>({ status: "idle" });

  async function checkUpdate() {
    setUpdate({ status: "checking" });
    try {
      setUpdate(await invoke<UpdateResult>("check_app_update"));
    } catch (error) {
      setUpdate({ status: "error", message: appErrorMessage(error) });
    }
  }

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
            {update.status === "available" ? (
              <Tooltip title="在浏览器中打开此版本的 GitHub 下载页">
                <Button type="primary" icon={<Download size={15} />} onClick={() => openLink(`${releases}/tag/v${update.version}`)}>
                  下载 v{update.version}
                </Button>
              </Tooltip>
            ) : (
              <Button type="primary" icon={<RefreshCw size={15} />} loading={update.status === "checking"} onClick={checkUpdate}>
                {update.status === "checking" ? "检查中…" : "检查更新"}
              </Button>
            )}
          </div>
        </div>
        <Alert
          type={update.status === "error" ? "error" : update.status === "current" ? "success" : "info"}
          showIcon
          title={updateNotice(update)}
        />
      </div>
    </section>
  );
}
