import { localizeMessage, tr } from "../../i18n";
import { useState, type ReactNode } from "react";
import { Alert, Button, Radio, Segmented, Tag, Tooltip } from "antd";
import { invoke } from "@tauri-apps/api/core";
import { Box, Globe, Package, RefreshCw } from "lucide-react";
import type { NginxChoice, NginxSource, SiteCertsNginxStatus } from "../../types";
import { usePanelData } from "../../hooks/usePanelData";
import { PanelData } from "../PanelData";
import { InstallDialog } from "../app-store/InstallDialog";
import type { useAppInstaller } from "../InstallProgress";
import styles from "./NginxInstaller.module.css";

export const nginxSourceLabels: Record<NginxSource, string> = {
  get bundled() { return tr("内置版"); },
  get stable() { return tr("官方稳定版"); },
  get mainline() { return tr("官方主线版"); },
  get starssh() { return tr("StarSSH 独立版"); },
};

type Kind = "bundled" | "official" | "starssh";
type Entry = { choice: NginxChoice; cached: boolean };
type Catalog = { entries: Entry[]; warning?: string };
type Props = {
  status: SiteCertsNginxStatus;
  installer: ReturnType<typeof useAppInstaller>;
  onClose: () => void;
  onInstall: (choice: NginxChoice) => Promise<void>;
};

const sources: { value: Kind; label: string; icon: ReactNode }[] = [
  { value: "bundled", get label() { return tr("内置版"); }, icon: <Package size={15} /> },
  { value: "official", get label() { return tr("Nginx 官方源"); }, icon: <Globe size={15} /> },
  { value: "starssh", get label() { return tr("StarSSH 独立版"); }, icon: <Box size={15} /> },
];

function preferredEntry(entries: Entry[], current?: string) {
  // Keep stable as the default unless it would downgrade a newer installation.
  if (!current) return entries[0];
  return entries.find(({ choice }) => choice.version.localeCompare(current, "en", { numeric: true }) >= 0) ?? entries[0];
}

export function NginxInstaller({ status, installer, onClose, onInstall }: Props) {
  const { busy } = installer;
  const { target, bundledVersion, installed, running } = status;
  const current = status.version?.replace(/^nginx\//, "");
  const [kind, setKind] = useState<Kind>(bundledVersion ? "bundled" : "official");
  const [selected, setSelected] = useState<NginxChoice>();
  const [error, setError] = useState("");
  const official = kind === "official";
  const offline = kind === "bundled";

  const versions = usePanelData(offline ? undefined : JSON.stringify([kind, target]), () =>
    invoke<Catalog>("site_certs_nginx_versions", { kind, target }));
  const catalog = versions.data;

  function load(next: Kind) {
    setKind(next);
    setSelected(undefined);
    setError("");
  }

  const entries: Entry[] = offline
    ? bundledVersion ? [{ choice: { source: "bundled", version: bundledVersion, id: "" }, cached: false }] : []
    : catalog?.entries ?? [];
  const source = selected?.source ?? preferredEntry(entries, current)?.choice.source;
  const channel = entries.filter((e) => e.choice.source === source);
  const entry = channel.find((e) => e.choice.id === selected?.id) ?? channel[0];
  const choice = entry?.choice;
  const older = choice && current && choice.version.localeCompare(current, "en", { numeric: true }) < 0;
  const same = choice && current === choice.version && status.source === choice.source;
  const download = !offline && !entry?.cached;
  const confirmText = !choice ? tr("安装") : same
    ? download ? tr("下载并重新安装") : tr("重新安装")
    : installed
      ? download ? tr("下载并切换到 {0}", choice.version) : tr("切换到 {0}", choice.version)
      : download ? tr("下载并安装 {0}", choice.version) : tr("安装 {0}", choice.version);

  async function install() {
    if (!choice || busy || versions.loading || versions.error) return;
    setError("");
    try {
      await onInstall(choice);
    } catch (reason) {
      setError(String(reason));
    }
  }

  return (
    <InstallDialog
      open
      installer={installer}
      version={choice?.version}
      title={installed ? tr("切换 Nginx 版本") : tr("安装 Nginx")}
      width={620}
      className="site-certs-form-modal"
      onCancel={onClose}
      onOk={install}
      okText={busy ? tr("正在安装…") : confirmText}
      okButtonProps={{ disabled: !choice || versions.loading || !!versions.error }}
    >
      <div className={styles.panel}>
        <div className={styles.line}>
          <span>{installed ? [tr("当前版本") + " " + (current ?? tr("未知")), status.source && nginxSourceLabels[status.source]].filter(Boolean).join(" · ") : tr("尚未安装")}</span>
          <span>{[target.repository, target.platform].filter(Boolean).join(" · ")}</span>
        </div>
        <Segmented<Kind> block value={kind} onChange={load} disabled={busy} options={sources} />
        {offline ? (
          <div className={styles.card}>
            {bundledVersion ? (
              <>
                <div className={styles.version}><strong>Nginx {bundledVersion}</strong><Tag color="success">{tr("支持离线安装")}</Tag></div>
                <span>{tr("随客户端提供，包含 StarSSH 扩展模块。只需 SSH 连接，安装时无需访问外网。")}</span>
              </>
            ) : tr("此开发版未包含内置 Nginx，请选择其他来源。")}
          </div>
        ) : (
          <>
            <div className={styles.line}>
              {official ? (
                <Radio.Group
                  optionType="button" buttonStyle="solid" value={source} disabled={busy}
                  options={["stable", "mainline"].map((value) => ({
                    value, label: value === "stable" ? tr("稳定版") : tr("主线版"),
                    disabled: !entries.some((e) => e.choice.source === value),
                  }))}
                  onChange={(event) => {
                    setSelected(entries.find((e) => e.choice.source === event.target.value)?.choice);
                    setError("");
                  }}
                />
              ) : <strong>{tr("StarSSH 发布的独立构建")}</strong>}
              <Tooltip title={tr("刷新版本列表")}>
                <Button aria-label={tr("刷新版本列表")} type="text" disabled={busy} loading={versions.loading}
                  onClick={() => { setError(""); void versions.refresh(); }} icon={<RefreshCw size={15} />} />
              </Tooltip>
            </div>
            <PanelData state={versions} label={tr("正在读取 Nginx 版本")} layout="list">
            {channel.length > 0 ? (
              <Radio.Group className={styles.list} key={source} value={choice?.id} disabled={busy}
                onChange={(event) => {
                  setSelected(channel.find((e) => e.choice.id === event.target.value)?.choice);
                  setError("");
                }}>
                {channel.map(({ choice: item, cached }, index) => (
                  <Radio className={styles.row} key={item.id} value={item.id}>
                    <span className={styles.version}>
                      <strong>{item.version}</strong>
                      <span className={styles.filename}>{item.id}</span>
                      {index === 0 && !catalog?.warning && <Tag color="processing">{tr("最新")}</Tag>}
                      {current === item.version && status.source === item.source && <Tag>{tr("当前版本")}</Tag>}
                      {cached && <Tag color="success">{tr("已缓存")}</Tag>}
                    </span>
                  </Radio>
                ))}
              </Radio.Group>
            ) : !error && <span>{tr("暂无可用版本，请选择其他来源。")}</span>}
            </PanelData>
            {catalog?.warning && <Alert type="warning" showIcon title={localizeMessage(catalog.warning)} />}
            <span>{official
              ? tr("本机从 nginx.org 下载软件包，服务器验签后只提取 Nginx 程序，仍由 StarSSH 管理。官方版可能缺少扩展模块，切换前会检查现有配置。")
              : tr("从 GitHub 下载带有扩展模块的独立版。验签后缓存在本机，其他同架构服务器也可复用。")}</span>
          </>
        )}
        {choice && (running || older) && (
          <Alert type="warning" showIcon title={(older ? tr("所选版本低于当前版本。") + " " : "") + (running ? tr("切换会重启 Nginx，网站可能短暂中断。") : "")} />
        )}
        {error && <Alert type="error" showIcon title={<div className={styles.error}>{localizeMessage(error)}</div>} />}
      </div>
    </InstallDialog>
  );
}
