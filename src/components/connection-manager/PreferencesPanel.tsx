import { Button, Switch, Tooltip, Typography } from "antd";
import { CircleHelp } from "lucide-react";
import type { AppPreferences } from "../../hooks/useAppPreferences";
import { ThemePicker } from "../../theme/ThemePicker";

export type PreferencesPanelProps = {
  values: AppPreferences;
  saving: boolean;
  onChange: (key: keyof AppPreferences, enabled: boolean) => void;
};

const settings = [
  {
    key: "restoreWorkspaceOnStartup",
    label: "启动时恢复工作区",
    help: "开启后，下次启动会恢复上次退出时的 SSH 标签页、面板布局和选中的标签。进入终端标签页时会自动连接。关闭后，下次启动直接进入配置中心。",
  },
  {
    key: "autoDownloadUpdates",
    label: "启动时自动检查并下载更新",
    help: "正式安装版会在启动后从 GitHub 下载新版本并验证签名。只有你确认后才会安装并重启。关闭后仍可在「关于」中手动检查。",
  },
  {
    key: "notifyAiAuthentication",
    label: "AI 连接需要确认时发送通知",
    help: "在 Windows 和 Linux 上，当 AI / MCP 连接等待你确认 SSH 主机身份或输入验证码等认证信息，并且 StarSSH 不在前台时，会发送系统通知并提示任务栏。关闭后，认证弹窗仍会出现。",
  },
] as const;

export function PreferencesPanel({ values, saving, onChange }: PreferencesPanelProps) {
  return (
    <section className="connection-manager-preferences" aria-label="偏好设置">
      <header className="connection-manager-section-header">
        <Typography.Title level={5}>偏好设置</Typography.Title>
      </header>
      <ThemePicker />
      {settings.map(({ key, label, help }) => (
        <div className="preference-row" key={key}>
          <div className="preference-label">
            <span>{label}</span>
            <Tooltip title={help} trigger={["hover", "focus"]}>
              <Button
                type="text"
                size="small"
                className="preference-help"
                icon={<CircleHelp size={15} aria-hidden="true" />}
                aria-label={`查看「${label}」说明`}
              />
            </Tooltip>
          </div>
          <Switch
            checked={values[key]}
            disabled={saving}
            aria-label={label}
            onChange={(enabled) => onChange(key, enabled)}
          />
        </div>
      ))}
    </section>
  );
}
