import { tr } from "../../i18n";
import { useId, type ReactNode } from "react";
import { Button, Tag, Tooltip } from "antd";
import { Bot, CircleHelp, Cloud, Code2, Info, KeyRound, Server, Settings } from "lucide-react";

const sections = {
  connections: {
    get title() { return tr("连接管理"); },
    icon: Server,
    get description() { return tr("按住 Ctrl 拖动连接可同时加入另一组。拖入 StarSSH 的 JSON 文件可导入连接。"); },
  },
  keys: {
    get title() { return tr("密钥库"); },
    icon: KeyRound,
    get description() { return tr("密钥对保存在本机，可用于多个连接。"); },
  },
  sync: {
    get title() { return tr("配置同步"); },
    icon: Cloud,
    get description() { return tr("前台活跃时，每分钟同步连接、服务器指纹、MCP 连接 ID、分组、脚本库和自建 CA。"); },
  },
  mcp: {
    title: "AI / MCP",
    icon: Bot,
    get description() { return tr("按连接授权 AI 巡检或管理服务器，在操作记录中核对敏感请求。"); },
  },
  scripts: {
    get title() { return tr("脚本库管理"); },
    icon: Code2,
    get description() { return tr("登录同步账号后，保存的脚本会自动同步到其他设备。"); },
  },
  preferences: {
    get title() { return tr("偏好设置"); },
    icon: Settings,
    get description() { return tr("设置语言、颜色主题、工作区菜单、启动与通知、服务器指纹确认和应用更新。"); },
  },
  about: {
    get title() { return tr("关于"); },
    icon: Info,
    get description() { return tr("查看 StarSSH 版本、更新状态和项目链接。"); },
  },
};

export type ConnectionManagerSection = keyof typeof sections;
const sectionKeys = Object.keys(sections) as ConnectionManagerSection[];

export function SettingsSidebar({ current, onChange, newVersion }: {
  current: ConnectionManagerSection;
  onChange: (section: ConnectionManagerSection) => void;
  newVersion?: string;
}) {
  return (
    <nav className="connection-manager-sidebar" aria-label={tr("设置")}>
      <div className="connection-manager-sidebar-title">{tr("设置")}</div>
      {sectionKeys.map((key) => {
        const { title, icon: Icon } = sections[key];
        return (
          <button
            key={key}
            type="button"
            className="connection-manager-nav-item"
            aria-current={current === key ? "page" : undefined}
            onClick={() => onChange(key)}
          >
            <Icon size={16} aria-hidden="true" />
            <span className="connection-manager-nav-label">
              {title}
              {key === "about" && newVersion && (
                <Tooltip title={`StarSSH v${newVersion}`}>
                  <Tag color="processing" variant="filled">{tr("新版本")}</Tag>
                </Tooltip>
              )}
            </span>
          </button>
        );
      })}
    </nav>
  );
}

export function SettingsPage({ section, subtitle, help, actions, bodyClassName, children }: {
  section: ConnectionManagerSection;
  subtitle?: ReactNode;
  help?: ReactNode;
  actions?: ReactNode;
  bodyClassName?: string;
  children: ReactNode;
}) {
  const headingId = useId();
  const { title, description, icon: Icon } = sections[section];
  return (
    <section className="settings-page" aria-labelledby={headingId}>
      <header className="settings-page-header">
        <div className="settings-page-heading">
          <span className="settings-page-icon"><Icon size={22} aria-hidden="true" /></span>
          <div>
            <div className="settings-page-title">
              <h1 id={headingId}>{title}</h1>
              {help && (
                <Tooltip
                  title={help}
                  trigger={["hover", "focus"]}
                  placement="rightTop"
                  classNames={{ root: "settings-page-help-tooltip" }}
                >
                  <Button
                    type="text"
                    size="small"
                    className="settings-page-help"
                    icon={<CircleHelp size={16} aria-hidden="true" />}
                    aria-label={tr("查看「{0}」说明", title)}
                  />
                </Tooltip>
              )}
            </div>
            <p>{subtitle ?? description}</p>
          </div>
        </div>
        {actions && <div className="settings-page-actions">{actions}</div>}
      </header>
      <div key={section} className={bodyClassName ? `settings-page-body ${bodyClassName}` : "settings-page-body"}>
        {children}
      </div>
    </section>
  );
}
