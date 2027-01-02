import type { AppPreferences } from "../../hooks/useAppPreferences";
import { languageNames, tr } from "../../i18n";
import { themes } from "../../theme/palettes";

export type Preference = {
  key: keyof AppPreferences | "language" | "theme" | "menu" | "about";
  label: string;
  description: string;
  keywords?: string[];
};

export type PreferenceGroup = {
  title: string;
  items: Preference[];
  hint?: string;
  category?: string;
};

// Resolve text when rendering so a language change also updates the search index.
export function preferenceGroups(menuLabels: string[]) {
  const notifications: Preference = {
    key: "notifyAiAuthentication", label: tr("AI 连接需要确认时通知我"),
    description: tr("StarSSH 在后台时发送系统通知"), keywords: ["MCP", "SSH"],
  };
  const workspace = tr("工作区与通知");
  const updates: PreferenceGroup = {
    title: tr("应用更新"),
    items: [
      { key: "autoDownloadUpdates", label: tr("每天自动检查更新"), description: tr("发现新版本后在后台下载并验证签名") },
      { key: "notifyAppUpdates", label: tr("新版本就绪时弹窗提醒"), description: tr("每个版本只提醒一次，确认后安装") },
    ],
  };
  const fingerprints: PreferenceGroup = {
    title: tr("指纹确认"),
    items: [
      {
        key: "autoConfirmSyncedHostKeys", label: tr("自动信任与同步记录一致的指纹"),
        description: tr("手动或 AI 连接时，指纹与同步记录一致且无冲突即可自动确认"),
        keywords: [tr("服务器指纹"), "MCP", "SSH"],
      },
      {
        key: "autoConfirmNewAiHostKeys", label: tr("AI 首次连接时自动信任指纹"),
        description: tr("仅对没有指纹记录的服务器生效，可能误信冒充者"),
        keywords: [tr("服务器指纹"), "MCP", "SSH"],
      },
    ],
    hint: tr("指纹发生变化或从明文文件导入时，仍需手动核对。手动首次连接没有指纹记录的服务器时，仍需确认服务器身份。"),
  };
  const general: PreferenceGroup[] = [
    {
      title: tr("界面"),
      items: [
        {
          key: "language", label: tr("界面语言"), description: tr("选择 StarSSH 使用的语言"),
          keywords: [tr("跟随系统"), ...Object.values(languageNames)],
        },
        {
          key: "theme", label: tr("颜色主题"), description: tr("统一设置界面、编辑器和终端的配色"),
          keywords: [tr("外观"), tr("深色"), tr("浅色"), ...themes.map(theme => theme.label)],
        },
      ],
    },
    {
      title: workspace,
      items: [
        { key: "restoreWorkspaceOnStartup", label: tr("启动时恢复工作区"), description: tr("恢复上次的 SSH 标签页和面板布局") },
        {
          key: "menu", label: tr("默认菜单"), description: tr("用于未单独设置菜单的服务器"),
          keywords: [tr("工作区菜单"), tr("应用入口"), tr("更多"), ...menuLabels],
        },
        notifications,
      ],
    },
    updates,
  ];
  const about: PreferenceGroup = {
    title: tr("关于"),
    items: [{ key: "about", label: "StarSSH", description: tr("在主窗口中查看更新和项目链接") }],
  };
  return {
    general,
    security: [fingerprints, { title: workspace, items: [notifications] }],
    about: [about, updates],
    searchable: [...general.map(group => ({ ...group, category: tr("通用") })), fingerprints, about],
  };
}

export function searchPreferences(groups: PreferenceGroup[], query: string) {
  const terms = query.toLowerCase().trim().split(/\s+/);
  return groups.map(({ title, items, category }) => ({
    title,
    items: items.filter(({ label, description, keywords = [] }) => {
      const text = [category, title, label, description, ...keywords].join(" ").toLowerCase();
      return terms.every(term => text.includes(term));
    }),
  })).filter(group => group.items.length);
}
