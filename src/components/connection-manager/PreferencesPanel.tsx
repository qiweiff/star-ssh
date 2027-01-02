import { languageNames, selectLanguage, tr, useLanguage, type Language } from "../../i18n";
import { App, Button, Select, Switch, Tooltip } from "antd";
import { CircleHelp, Languages } from "lucide-react";
import type { AppPreferences } from "../../hooks/useAppPreferences";
import { ThemePicker } from "../../theme/ThemePicker";
import { DefaultMenuSetting } from "./DefaultMenuSetting";
import { SettingsPage } from "./SettingsLayout";

export type PreferencesPanelProps = {
  values: AppPreferences;
  saving: boolean;
  onChange: (key: keyof AppPreferences, enabled: boolean) => void;
};

const settings = [
  {
    key: "restoreWorkspaceOnStartup",
    get label() { return tr("启动时恢复工作区"); },
    get help() { return tr("开启后，下次启动会恢复上次退出时的 SSH 标签页、面板布局和选中的标签。进入终端标签页时会自动连接。关闭后，下次启动直接进入配置中心。"); },
  },
  {
    key: "notifyAiAuthentication",
    get label() { return tr("AI 连接需要确认时发送通知"); },
    get help() { return tr("在 Windows 和 Linux 上，当 AI / MCP 连接等待你确认 SSH 主机身份或输入验证码等认证信息，并且 StarSSH 不在前台时，会发送系统通知并提示任务栏。关闭后，认证弹窗仍会出现。"); },
  },
] as const;

const hostKeySettings = [
  {
    key: "autoConfirmSyncedHostKeys",
    get label() { return tr("自动确认与同步记录一致的指纹"); },
    get help() { return tr("手动或 AI 连接时，如果服务器指纹与同步记录一致且没有冲突，自动在本机信任。关闭后，新设备首次连接时需手动确认。指纹发生变化或来自明文导入时仍需核对。"); },
  },
  {
    key: "autoConfirmNewAiHostKeys",
    get label() { return tr("AI 连接无指纹记录的服务器时自动确认"); },
    get help() { return tr("开启后，AI / MCP 会信任并保存首次收到的指纹，可能误信冒充的服务器。仅对没有指纹记录的主机和端口生效。手动首次连接这类服务器时仍需确认。"); },
  },
] as const;

const updateSettings = [
  {
    key: "autoDownloadUpdates",
    get label() { return tr("每天自动检查更新"); },
    get help() { return tr("正式安装版每天检查一次，发现新版本后会在后台下载并验证签名。关闭后仍可在「关于」中手动检查。"); },
  },
  {
    key: "notifyAppUpdates",
    get label() { return tr("新版本就绪时弹窗提醒"); },
    get help() { return tr("安装包通过验证后，每个版本只弹窗提醒一次。关闭后仍会在顶部 StarSSH 标签和「关于」显示更新标记。只有你确认后才会安装并重启。"); },
  },
] as const;

export function PreferencesPanel({ values, saving, onChange }: PreferencesPanelProps) {
  const { preference, locale } = useLanguage();
  const { message } = App.useApp();
  function renderSetting({ key, label, help }: { key: keyof AppPreferences; label: string; help: string }) {
    return (
      <div className="preference-row" key={key}>
        <div className="preference-label">
          <span>{label}</span>
          <Tooltip title={help} trigger={["hover", "focus"]}>
            <Button
              type="text"
              size="small"
              className="preference-help"
              icon={<CircleHelp size={15} aria-hidden="true" />}
              aria-label={tr("查看「{0}」说明", label)}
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
    );
  }

  return (
    <SettingsPage section="preferences">
      <div className="preference-row language-setting">
        <label className="preference-label" htmlFor="interface-language">
          <Languages size={17} aria-hidden="true" />{tr("界面语言")}
        </label>
        <Select<Language>
          id="interface-language"
          value={preference}
          options={[
            { value: "system", label: preference === "system" ? tr("跟随系统（{0}）", languageNames[locale]) : tr("跟随系统") },
            ...Object.entries(languageNames).map(([value, label]) => ({ value, label })),
          ]}
          onChange={language => {
            if (!selectLanguage(language)) message.warning(tr("语言已切换，但无法保存到本机。下次启动将恢复原设置。"));
          }}
        />
      </div>
      <ThemePicker />
      <DefaultMenuSetting />
      <h2 className="preference-group-title">{tr("启动与通知")}</h2>
      {settings.map(renderSetting)}
      <h2 className="preference-group-title">{tr("服务器指纹")}</h2>
      {hostKeySettings.map(renderSetting)}
      <h2 className="preference-group-title">{tr("应用更新")}</h2>
      {updateSettings.map(renderSetting)}
    </SettingsPage>
  );
}
