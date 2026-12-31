import { useId, type ReactNode } from "react";
import { Button, Tag, Tooltip } from "antd";
import { Bot, CircleHelp, Cloud, Code2, Info, KeyRound, Server, Settings } from "lucide-react";

const sections = {
  connections: {
    title: "连接管理",
    icon: Server,
    description: "按住 Ctrl 拖动连接可同时加入另一组。拖入 StarSSH 的 JSON 文件可导入连接。",
  },
  keys: {
    title: "密钥库",
    icon: KeyRound,
    description: "密钥对保存在本机，可用于多个连接。",
  },
  sync: {
    title: "配置同步",
    icon: Cloud,
    description: "前台活跃时，每分钟同步连接、服务器指纹、MCP 连接 ID、分组、脚本库和自建 CA。",
  },
  mcp: {
    title: "AI / MCP",
    icon: Bot,
    description: "在 StarSSH 完成 OTP 验证后，可用系统 ssh 或 scp 连接本机网关。",
  },
  scripts: {
    title: "脚本库管理",
    icon: Code2,
    description: "登录同步账号后，保存的脚本会自动同步到其他设备。",
  },
  preferences: {
    title: "偏好设置",
    icon: Settings,
    description: "设置颜色主题、工作区菜单、启动与通知、服务器指纹确认和应用更新。",
  },
  about: {
    title: "关于",
    icon: Info,
    description: "查看 StarSSH 版本、更新状态和项目链接。",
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
    <nav className="connection-manager-sidebar" aria-label="设置">
      <div className="connection-manager-sidebar-title">设置</div>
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
            <span>{title}</span>
            {key === "about" && newVersion && (
              <Tooltip title={`StarSSH v${newVersion}`}>
                <Tag color="processing" variant="filled">新版本</Tag>
              </Tooltip>
            )}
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
                    aria-label={`查看「${title}」说明`}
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
