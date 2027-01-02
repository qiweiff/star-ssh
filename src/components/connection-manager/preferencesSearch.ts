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
export function preferenceGroups(menuLabels: string[], allowAiSshFallback: boolean) {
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
    items: [{ key: "about", label: "StarSSH", description: tr("查看版本、更新和项目链接") }],
  };
  const sshLabel = tr("原始 SSH / SFTP 需单独授权");
  const explicitSsh = tr("仅在你明确要求且连接 ID 已授权时使用。");
  const fallbackSsh = tr("仅限已开启原始 SSH / SFTP 的连接 ID。权限不足、等待审批、操作被拒、失败或结果未知时，不能改走 SSH / SFTP。");
  const confirmation = {
    title: tr("授权范围"),
    cases: [
      { key: "scope", label: tr("目标或范围不明确时先询问"), description: tr("例如，未指定服务器，或需要操作授权范围外的服务器。") },
      { key: "risk", label: tr("新增高风险操作前先确认"), description: tr("例如，从排查故障转为重启服务或删除数据。") },
      { key: "ssh", label: sshLabel, description: allowAiSshFallback ? fallbackSsh : explicitSsh },
    ] as const,
    note: tr("仅通过 MCP 提示词引导"),
    behavior: tr("AI 是否遵守取决于模型能力和客户端规则。"),
    limits: tr("此设置不会扩大连接权限，也不会跳过 StarSSH 或客户端的审批。"),
    reconnect: tr("更改后，请在 AI 客户端重新连接 StarSSH MCP。"),
  };
  const guidance = [confirmation.title, confirmation.note, confirmation.behavior, confirmation.limits, confirmation.reconnect];
  const mcp: PreferenceGroup = {
    title: tr("操作确认"), category: "AI / MCP",
    items: [{
      key: "reduceAiConfirmations", label: tr("同一任务内减少重复确认"),
      description: tr("开启后，提示 AI 在你已授权的服务器和任务范围内连续操作，不再逐步询问。"),
      keywords: [...guidance, ...confirmation.cases.filter(rule => rule.key !== "ssh").flatMap(rule => [rule.label, rule.description])],
    }, {
      key: "allowAiSshFallback", label: tr("缺少对应工具时使用 SSH / SFTP"),
      description: tr("AI 先查找 StarSSH 工具。没有对应工具时，可在已授权的任务和服务器范围内自行使用 SSH / SFTP，无需另行询问。"),
      keywords: [...guidance, sshLabel, explicitSsh, fallbackSsh],
    }],
  };
  return {
    general,
    security: [fingerprints, { title: workspace, items: [notifications] }],
    mcp: [mcp], confirmation,
    about: [about, updates],
    searchable: [...general.map(group => ({ ...group, category: tr("通用") })), fingerprints, mcp, about],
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
