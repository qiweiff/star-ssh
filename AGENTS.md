# AGENTS.md

## 分支与合并流程

采用 GitHub Flow。`main` 是唯一的长期分支，保持可发布状态，不在上面直接开发或推送。分支保护同样适用于管理员，禁止强制推送或删除 `main`。

1. **新建分支。** 先执行 `git fetch origin`，从最新的 `origin/main` 创建短期分支。一个分支只做一件事。新功能用 `feature/*`，修复用 `fix/*`，文档用 `docs/*`，重构用 `refactor/*`。
2. **开发与审查。** 按 [贡献指南](CONTRIBUTING.md) 运行与改动相关的本地检查。提交前请子 Agent 独立审查本次改动，修复发现的问题并复查通过后再提交。
3. **提交 PR。** 推送工作分支，向 `main` 创建草稿 Pull Request，说明改动目的、影响和验证结果。后续修改推送到同一分支，对新增改动重复检查和审查。
4. **合并。** 确保分支已同步最新的 `main`，且当前 PR 的 [GitHub Actions CI](.github/workflows/ci.yml) 三项检查 `frontend`、`go`、`desktop` 全部通过，再将 PR 转为可审查状态并合并。子 Agent 审查在提交前完成，GitHub 不强制要求其他账号批准。
5. **清理。** 确认 PR 已合并，切回并快进更新本地 `main`，删除本次任务的本地和远程工作分支。
6. **按需发布。** 合并不自动发版。仅在明确要求发布时，按 [版本发布流程](docs/releasing.md) 为 `main` 上已验证的提交打版本标签。

## 项目说明索引

- 下次大版本升级时，按[兼容清理清单](docs/releasing.md#下次大版本升级)移除旧版兼容处理。
- 自动补全规避规则：`docs/autocomplete-guidelines.md`
- 第三方工作流接入 Nginx 切流：`docs/nginx-upstream-cli.md`
- 应用商店安装流程和新应用接入见 `docs/app-store-install.md`。受管服务在 `helper/store-apps.json` 登记，由前端、桌面端和远端 helper 共同读取。

## MCP 管理能力

桌面命令与管理操作的分类见 [覆盖清单](docs/mcp-coverage.md)。新增命令时更新对应条目和测试。新增管理动作在 `src-tauri/src/management/catalog.rs` 显式登记，复用原业务层，复查授权、审批、资源版本和输出字段。原始 SSH 与管理权限分开，管理请求不得在拒绝后改走原始网关。

`forward.*` 与 `compose.redisConnect` 使用后台 SSH 连接，与桌面端共用转发规则。转发不能依赖终端标签页。修改时检查无终端、多个终端、关闭终端、跨授权隔离、撤权和断线后的监听清理。

管理动作区分服务器与本机。服务器和分组 ID 只操作目标服务器，不能管理本机资源库。本机 ID 只在当前设备的当前配置有效，不参与同步，按类别授权并逐项审批。新增动作时核对 `target`、`localScope` 和不同 ID 之间的拒绝用例。

自动同意按服务器或分组 ID 仅保存在本机，默认关闭，只适用于完整管理和自定义授权范围内的请求。涉及补充本机字段、选择资源或输入确认内容时保留人工核对。跨目标操作必须复核所有相关 ID。后端统一判定并记录审批结果，快捷审批与操作记录复用同一审批路径。只有 `waiting` 触发审批提醒，`queued` 由桌面端继续处理。系统通知不得包含目标、命令、参数或凭据。

## i18n 维护

- 桌面界面保留简体中文原文，同时维护英文、俄文和日文。新增或修改界面文案时，用 `tr` 或 `trNode` 标记完整句子，运行 `npm run i18n:sync`，补齐 `src/i18n/{en,ru,ja}.json`，再执行 `npm run i18n:check`。
- 状态判断、筛选与持久化使用稳定值。仅在显示时翻译应用消息，保留用户输入、命令、路径、协议值和远端输出原文。菜单和列定义要随语言切换更新。
- 翻译流程、验证方法与变更记录见 [i18n 维护记录](docs/i18n.md)。新增语言、调整回退方式或扩展翻译范围时同步更新记录。

## 界面主题

- 在 `src/theme/palettes.ts` 的 `themes` 注册主题。每套主题提供界面基础色和 Shiki 语法配色。CSS 变量、ANSI 终端色、Monaco 主题与偏好设置中的预览由同一份注册表生成。
- 业务样式使用 `--app-*` 语义变量，布局放在对应面板的 CSS 中。Ant Design 控件的外观集中在 `src/theme/antd.ts`，键盘焦点在 `src/styles/base.css`。危险操作用 `danger`，状态标签用 `success`、`warning`、`error` 或 `processing`。
- 悬浮说明统一使用 Ant Design 的 `<Tooltip title="说明">…</Tooltip>`，省略文本可用 `Typography` 的 `ellipsis.tooltip`。图标按钮同时提供 `aria-label`。原生元素和按钮上的 `title` 由 `npm test` 检查，弹窗标题、表头等内容仍使用组件的 `title` 属性。
- `npm test` 包含样式重复定义、硬编码颜色、主题对比度和渲染器配色的一致性检查。

## Helper 变更

- helper 在远端数据目录创建顶层条目时，在 `helper/data-layout.json` 声明其用途，并通过 `dataLayout` 引用名称。桌面端读取同一份定义来识别目录和选择迁移内容。
- 修改 helper 行为、输出协议或前端依赖的 helper 语义时，更新 `helper/schema-version.txt`，不要误改应用版本号。
- 更新 schema 后重新构建 helper 二进制到 Tauri resources：`/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -Command npm run build:helper`

## 工作区面板菜单

- 左右工作区“添加面板”下拉菜单按主次分组，不是单纯全局排序。分隔线上方是当前侧的主功能，分隔线下方是另一侧或次要功能。
- 菜单定义在 `src/utils/workspaceTabs.ts`：`LEFT_PRIMARY_ADD_KEYS` 控制左侧上半部分，`RIGHT_PRIMARY_ADD_KEYS` 控制右侧上半部分，`workspaceAddMenuItems` 负责生成上下分组。
- 菜单由 `src/workspace/SshWorkspace.tsx` 的 `renderSide` 渲染。点击走 `useWorkspacePanels.openItem`，面板归属和排序由 `src/workspace/layout.ts` 的 `placePanel` 更新。
- 左侧主功能依次是文件管理器和 Tmux。右侧主功能是终端。
- 「脚本库」在终端工具栏的搜索按钮左侧，命令面板的「打开脚本库」使用同一浮窗。浮窗绑定当前终端，不占工作区面板，关闭或切换终端后收起。常用脚本仅在本机保存 ID。
- SSH 工作区左上角的菜单由 `src/workspace/WorkspaceMenu.tsx` 渲染，支持点击或悬停打开。首项「工作区」固定，初始常用项依次是概览、应用商店、证书/网站、Docker 和系统。其他功能和当前服务器已安装应用在「更多」中侧开。「系统」仍可直达五个标签页。
- 配置中心「偏好设置 → 工作区菜单」中的默认菜单在 `src/components/connection-manager/DefaultMenuSetting.tsx` 中即时保存，每台服务器的自定义菜单由 `src/workspace/WorkspaceMenuEditor.tsx` 编辑。`src/workspace/menuPreferences.ts` 在本机按已保存连接 ID 区分，临时连接按账号、主机和端口区分。恢复默认会删除该连接的单独设置，使其继续跟随默认菜单。
- 菜单与应用商店共用 `AppStorePanel` 的已验签目录和卡片状态。应用走已有管理入口，Docker 复用工作区，Nginx 打开证书/网站。新增带编辑或执行状态的管理页应使用 `useStoreMenuGuard` 保护未保存内容和进行中的操作。

## UI 名词对照表

| 用户常说 | 代码/专业名词 | 主要路径 | 定位关键词 |
| --- | --- | --- | --- |
| 编辑器、类似 VS Code 的编辑器 | 每个 SSH 标签共享一个 Monaco 编辑器，默认在终端上方。标题栏切换面板，分隔线调整高度 | `src/components/WorkspaceFileEditor.tsx`、`src/components/RemoteEditorWorkspace.tsx`、`src/components/RemoteFileEditor.tsx`、`src/workspace/WorkspaceEditorControls.tsx`、`src/editor/*`、样式在 `src/styles/editor.css` | `WorkspaceFileEditor`、`RemoteEditorWorkspace`、`RemoteFileEditor`、`EditorDivider`、`monaco` |
| 证书/网站、网站/证书 | 证书网站面板 | `src/components/SiteCertsPanel.tsx`、`src/components/SiteCertsSections.tsx`、`src/components/site-certs/*`、样式在 `src/styles/site-certs.css` | `SiteCertsPanel`、`site-certs`、`site-certs-panel` |
| 文件管理器 | 文件工作区 / 远程文件管理器 | `src/components/FileWorkspaceTabs.tsx`、`src/components/RemoteFileManager.tsx`、`src/components/RemoteFileActionPanel.tsx`、样式在 `src/styles/files.css` | `FileWorkspaceTabs`、`RemoteFileManager`、`file-workspace-tabs`、`file-action-panel` |
| 左上角 StarSSH 标签 | StarSSH 标签固定在首位，不能拖动或关闭。没有 SSH 标签时直接显示配置中心 | `src/App.tsx`，样式在 `src/styles/shell.css` | `configuration-tab`、`terminal-tabs` |
| 左右面板 | SSH 工作区左右分栏 | `src/workspace/SshWorkspace.tsx`、`src/workspace/layout.ts`，布局工具在 `src/utils/workspaceTabs.ts`，样式在 `src/styles/shell.css` | `ssh-workspace`、`file-workspace-tabs`、`workspace-tabs`、`workspaceGridTemplateColumns` |
| 左面板侧边栏 | 左侧工作区标签栏 / 左侧面板 TabBar | `src/workspace/SshWorkspace.tsx`，样式在 `src/styles/shell.css` | `file-workspace-tabs`、`renderSide("left")`、`useWorkspacePanels` |
| 右面板侧边栏 | 右侧工作区标签栏 / 右侧面板 TabBar | `src/workspace/SshWorkspace.tsx`，样式在 `src/styles/shell.css` | `workspace-tabs`、`renderSide("right")`、`useWorkspacePanels` |
| 配置中心 | 点击左上角的 StarSSH 标签打开的页面 | `src/App.tsx`、`src/components/ConnectionManagerPage.tsx`、表单在 `src/components/connection-manager/`，数据和操作在 `src/hooks/useConnectionManager.ts` | `ConnectionManagerPage`、`connection-manager`、`openConnectionManager` |
| 密钥库、SSH 管理 | 配置中心管理本机 SSH 密钥对，系统下按服务器和登录账号管理公钥授权 | `src/components/ssh-keys/`、`src/components/SshManagementPanel.tsx`、`src-tauri/src/ssh_management.rs`、`src-tauri/src/ssh_management/` | `KeyLibraryPanel`、`ServerGrants`、`ssh_management_local_keys`、`ssh_management_authorized_keys` |
| 配置同步 | 自动双向同步、账号和双重验证 | `src/components/SyncSettingsPanel.tsx`、`src/hooks/useConfigSync.ts`、`src-tauri/src/config_sync/`、`backend/src/` | `SyncSettingsPanel`、`SyncScheduler`、`sync_action` |
| 脚本库 | 终端工具栏 / 脚本库面板 / 脚本库管理 | `src/components/TerminalPanel.tsx`、`src/components/TerminalScriptLibrary.tsx`、`src/components/ScriptLibraryPanel.tsx`、数据命令在 `src-tauri/src/saved_connections.rs` | `TerminalScriptLibrary`、`ScriptLibraryPanel`、`list_script_library`、`save_script_library`、`_scripts.json` |
| 终端 | xterm 终端面板 / SSH 会话 Pane | `src/components/TerminalPanel.tsx`、状态逻辑在 `src/hooks/useTerminalTabs.ts`、后端命令在 `src-tauri/src/session.rs` | `TerminalPanel`、`useTerminalTabs`、`ssh_write`、`terminalPanes` |
| 任务、传输任务 | 文件传输悬浮面板（文件标签页右下角的悬浮按钮+面板，不再是工作区面板） | `src/components/FileTransferDock.tsx`、入口在 `src/components/FileWorkspaceTabs.tsx`、任务状态在 `src/hooks/useFileTransfers.ts`，上传下载在 `src/utils/fileTransferActions.ts` | `FileTransferDock`、`transferTasksByTabId`、`file-transfer-progress`、`file-transfer-dock` |
| host 管理器 | hosts 文件管理面板 | `src/components/HostManagerPanel.tsx` | `HostManagerPanel`、`host-manager-panel` |
| 环境变量 | 远端环境变量面板 | `src/components/EnvironmentManagerPanel.tsx` | `EnvironmentManagerPanel`、`list_remote_environment` |
| 系统、服务器设置、远端数据目录 | 工作区「系统」下的「服务器设置」集中管理当前服务器的设置，包括远端数据目录与迁移 | `src/workspace/WorkspaceSidebar.tsx`、`src/utils/workspaceTabs.ts`、`src/components/ServerSettingsPanel.tsx`、`src/components/RemoteDataDirModal.tsx` | `WORKSPACE_SIDEBAR_SYSTEM_KEYS`、`ServerSettingsPanel`、`get_remote_data_dir`、`set_remote_data_dir` |
| 概览、服务器状态、实时监控 | 工作区概览页，显示负载、CPU、内存、磁盘和网络 | `src/components/overview/`、`src/styles/overview.css`、`src-tauri/src/helper_transfer.rs`、`helper/src/system.rs` | `OverviewPanel`、`get_star_ssh_overview` |
| 进程管理器 | 远端进程管理面板 | `src/components/ProcessManagerPanel.tsx` | `ProcessManagerPanel`、`get_star_ssh_process_list` |
| 程序运行 | 由 systemd 或 OpenRC 管理的远端程序及其日志 | `src/components/ProgramsPanel.tsx`、`src-tauri/src/programs.rs`、`helper/src/programs.rs`、`helper/src/service.rs` | `ProgramsPanel`、`programs_action`、`Service` |
| 应用商店 | 签名目录、统一安装流程、受管服务、Xray-core、frp 和 Nginx 管理 | `src/components/app-store/`、`src-tauri/src/app_store/`、`helper/src/store/mod.rs` | `AppStorePanel`、`CatalogInstaller`、`useAppManager`、`store::run`、`app_store_install`、`app_store_action`、`storeCommand` |
| 集群 | 服务器配对、用户授权、配置和证书分发 | `docs/clusters.md`、`src/components/clusters/`、`src-tauri/src/clusters.rs`、`helper/src/cluster/` | `ClustersPanel`、`cluster_action`、`cluster::run`、`reconcile` |
| Docker | Docker 面板 | `src/components/DockerPanel.tsx`、后端在 `src-tauri/src/docker.rs` | `DockerPanel`、`docker_container_list` |
| 端口转发 | SSH 端口转发规则面板 | `src/components/PortForwardPanel.tsx`、规则管理在 `src-tauri/src/port_forward/rules.rs` | `PortForwardPanel`、`set_ssh_port_forward_enabled` |
| Tmux | Tmux 会话面板 | `src/components/TmuxPanel.tsx`、后端在 `src-tauri/src/tmux.rs` | `TmuxPanel`、`tmux_list`、`tmux_session_create` |
| Cron、定时任务 | Cron 管理器面板（用户 crontab + 系统级 /etc/crontab、/etc/cron.d、周期目录；系统级仅 root 可见可改） | `src/components/CronPanel.tsx`、后端在 `src-tauri/src/cron.rs` | `CronPanel`、`cron_list`、`cron_save_user`、`cron_save_file`、`cron-panel` |
