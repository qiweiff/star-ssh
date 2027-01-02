# StarSSH 管理操作与桌面命令

使用示例见 [AI 助手接入指南](ssh-mcp.md)。开发时先查看 [Rust 操作注册表](../src-tauri/src/management/catalog.rs)。下表按业务列出入口及桌面保留的职责，星号表示同一模块的操作。`starssh_actions` 的 `target` 区分 `server` 和 `local`。服务器操作使用单台服务器 ID 或分组 ID 和成员标识。本机操作使用独立的本机 ID，按 `localScope` 授权，每次都要在桌面确认。禁止直接把桌面命令、连接配置或审批结果作为 MCP 参数。

服务器或分组 ID 的「完整管理」和「自定义」可在本机开启自动同意，默认关闭。后端根据本次计划复核授权和目标，记录自动同意结果。需要选择本机资源、补充本机字段或输入确认内容时，仍需用户核对。

自动同意的计划返回 `requiresApproval=false`。提交后，`running` 表示执行中，`queued` 表示等待桌面执行或忙时重试，保持桌面端运行并用 `starssh_task_status` 查询。只有 `waiting` 才提示人工审批。

| 功能 | 管理操作 | 行为与交互边界 | 桌面命令 |
| --- | --- | --- | --- |
| 应用更新和偏好 | `desktop.version`、`desktop.update`、`desktop.install`、`desktop.open`、`preferences.*` | `desktop.open` 的 `preferences` 分区打开配置中心右侧的偏好设置页。更新交给桌面确认安装，沿用未保存和传输保护。`reduceAiConfirmations` 和 `allowAiSshFallback` 独立生效，默认关闭，仅影响下次 MCP 初始化的提示词。通过 `preferences.set` 修改仍需独立的本机 ID 授予偏好设置权限并逐项审批。 | `app_update::check_app_update`、`app_update::install_app_update`、`get_app_preferences`、`save_app_preferences` |
| 认证交互 | `desktop.open` | 登录验证由桌面完成。无需向 AI 发送验证码。 | `list_keyboard_interactive_requests`、`respond_keyboard_interactive`、`ssh_totp::validate_ssh_totp` |
| 本机 MCP ID | 仅桌面 | 只允许用户在当前配置的「AI / MCP → 本机管理」查看、生成、修改、停用或删除本机 ID。ID 与授权不参与同步，AI 无法通过 MCP 为自己授权。 | `management::local_id::get_local_mcp_id`、`management::local_id::set_local_mcp_id` |
| MCP 与授权 | `desktop.open` | 原有分组查询、会话和连接工具继续可用。仅用户能在桌面修改授权或开启自动同意。右下角铃铛和操作记录共用审批接口。 | `get_ai_mcp_config`、`list_ai_connection_ids`、`create_ai_connection_id`、`create_ai_group_id`、`set_ai_connection_id_enabled`、`delete_ai_connection_id`、`management::set_ai_management`、`management::management_tasks`、`management::management_options`、`management::management_review` |
| SSH 会话 | `terminal.run` | 只对独立通道执行命令。交互式输入、尺寸和标签页归用户。原始网关另授权。 | `ssh_connect`、`ssh_service::ssh_pool_status`、`ssh_cancel_connect`、`ssh_write`、`ssh_resize`、`ssh_disconnect` |
| MCP 审批通知 | 仅桌面 | 系统通知只提示有待审批请求，不显示目标、命令或参数。点击通知不会批准操作。 | `mcp_notification::notify_mcp_approval` |
| 端口转发 | `forward.*` | 与桌面共用规则。MCP 在后台建立或复用 SSH 连接，无需打开终端或授权原始网关。仅能控制当前授权和目标持有的活动转发，用户可在「端口转发」停用或删除。 | `list_ssh_port_forwards`、`create_ssh_port_forward`、`set_ssh_port_forward_enabled`、`delete_ssh_port_forward` |
| 准备 helper | `helper.*` | 状态检查不上传，需明确执行准备计划。 | `install_star_ssh_helper` |
| 概览和进程 | `system.*`、`process.*` | 按进程身份复核，发送信号需要用户输入进程 ID 确认。 | `get_star_ssh_overview`、`get_star_ssh_process_list`、`kill_star_ssh_process` |
| 程序运行 | `program.*` | 按配置版本预检并管理生命周期。日志只返回摘要。 | `programs::programs_action` |
| 集群 | `cluster.*` | 主节点和新成员分别核验。`cluster.add` 仅在两个 ID 均开启自动同意时才可免去人工审批。已有成员依据集群签名与域名授权分发。 | `clusters::cluster_action` |
| 应用商店 | `store.*`、`compose.*`、`database.*` | 已验签目录、原生应用和 Compose 模板共用已有后端。配置合并时数组整体替换。`compose.redisConnect` 复用后台转发流程和权限检查。 | `app_store::app_store_catalog`、`app_store::app_store_action`、`app_store::compose::app_store_compose`、`app_store::install::app_store_install` |
| 环境变量 | `environment.*` | 只返回变量名。 | `list_remote_environment` |
| Docker 容器和日志 | `docker.container.*` | 日志按限定行数统计。桌面保留持续日志流。 | `docker_container_list`、`docker_container_inspect`、`docker_container_logs`、`docker_container_control`、`docker_container_delete`、`docker_container_run`、`docker_log_stream_start`、`docker_log_stream_stop` |
| Docker 概览与引擎 | `docker.dashboard`、`docker.engine.*` | 检查状态与可安装版本，安装需单独提交计划。 | `docker_dashboard`、`docker_engine_status`、`docker_engine_versions`、`docker_engine_apply` |
| Docker 镜像与空间 | `docker.image.*`、`docker.system.*`、`docker.prune` | 拉取镜像时可请求关闭 SSH 通道。请回读镜像列表核实，已完成的下载不会撤销。 | `docker_image_list`、`docker_image_pull_start`、`docker_image_pull_stop`、`docker_image_delete`、`docker_image_prune`、`docker_system_df`、`docker_prune` |
| Docker Compose | `docker.compose.*` | 区分 Compose 项目与商店模板。 | `docker_compose_list`、`docker_compose_control`、`docker_compose_logs`、`docker_compose_ps` |
| Docker 网络与卷 | `docker.network.*`、`docker.volume.*` | 删除商店卷需在商店核对全名。 | `docker_network_list`、`docker_network_inspect`、`docker_network_create`、`docker_network_delete`、`docker_network_connect`、`docker_network_disconnect`、`docker_volume_list`、`docker_volume_inspect`、`docker_volume_create`、`docker_volume_delete` |
| Nginx 与上游 | `nginx.*` | 安装、版本、控制和上游。 | `site_certs_nginx_status`、`site_certs_nginx_versions`、`site_certs_nginx_control`、`site_certs_nginx_upstream_list`、`site_certs_nginx_upstream_save`、`site_certs_nginx_upstream_delete` |
| CA 与信任 | `ca.*` | 管理本机 CA 需要本机 ID。`ca.trust.*` 和 `cert.self` 使用目标服务器的授权，由用户审批时在桌面选定 CA。 | `site_certs_ca_list`、`site_certs_ca_generate`、`site_certs_ca_export_cert`、`site_certs_ca_import`、`site_certs_trust_install`、`site_certs_trust_check` |
| 证书与账户 | `cert.*` | 长任务可查询和请求取消。手动 DNS 使用订单标识继续。 | `site_certs_cert_issue`、`site_certs_cert_issue_public_direct`、`site_certs_accounts`、`site_certs_issue_cancel`、`site_certs_cert_external_save`、`site_certs_cert_list`、`site_certs_cert_auto_renew_save`、`site_certs_cloudflare_token_verify`、`site_certs_cert_delete_record`、`site_certs_cert_remote_status`、`site_certs_cert_delete_remote` |
| 网站 | `website.*` | 网站配置修改保留未指定的已有选项。 | `site_certs_website_list`、`site_certs_website_save`、`site_certs_website_repair_certificate`、`site_certs_website_backend_probe`、`site_certs_website_docker_ports`、`site_certs_website_delete`、`site_certs_website_config_reset` |
| Tmux | `tmux.*` | 会话和窗口管理。 | `tmux_list`、`tmux_session_create`、`tmux_window_create`、`tmux_window_kill`、`tmux_window_rename`、`tmux_window_select` |
| Cron | `cron.*` | 只读返回摘要，写入核对内容版本。 | `cron_status`、`cron_list`、`cron_save_user`、`cron_save_file` |
| 密钥库与 SSH 登录策略 | `ssh.*`、`key.*` | `key.*` 管理本机密钥库。`ssh.*` 按目标服务器授权。安装公钥时，用户在桌面选择本机密钥。验证登录、撤销公钥或更改登录策略时可选密钥，留空沿用该连接的登录凭据。口令由桌面接收。 | `ssh_management_authorized_keys`、`ssh_management_connection_key`、`ssh_management_delete_key`、`ssh_management_enable_public_key`、`ssh_management_export_key`、`ssh_management_generate_key`、`ssh_management_install_key`、`ssh_management_local_keys`、`ssh_management_login_policy`、`ssh_management_revoke_key`、`ssh_management_scan_login_rules`、`ssh_management_set_password_policy`、`ssh_management_verify_key` |
| 服务器设置 | `server.*` | 预览目录迁移并要求用户输入目标路径确认。 | `get_remote_data_dir`、`set_remote_data_dir` |
| 连接与分组 | `connection.*`、`group.*` | 本机 ID 的「连接与分组」覆盖当前配置中的所有连接。导出文件由用户指定。最近连接由桌面维护。 | `list_saved_connections`、`saved_connections::get_saved_connection`、`saved_connections::connection_group_catalog`、`save_connection`、`import_saved_connection`、`delete_saved_connection`、`move_saved_connection`、`list_recent_connection_metadata`、`mark_recent_connection`、`list_custom_groups`、`save_custom_groups`、`delete_custom_group`、`rename_connection_group`、`export_saved_connection` |
| 配置同步 | `sync.*` | 使用本机 ID 的「配置同步」权限。账号认证、双重验证和指纹信任由桌面承接。 | `config_sync::sync_authenticate`、`config_sync::sync_action`、`config_sync::sync_status` |
| 脚本审批选项 | 仅桌面 | 审批 `script.run` 时由用户选择本机脚本并核对内容。候选列表只在桌面提供，不随服务器操作返回给 MCP。 | `management::management_script_choices` |
| 脚本库 | `script.*` | 管理脚本库使用本机 ID。`script.run` 使用目标服务器授权，核对脚本版本后以非交互方式执行。 | `list_script_library`、`save_script_library` |
| 本机文件与剪贴板 | `file.upload`、`file.download`、`connection.import`、`key.export` | 文件系统选择与剪贴板留在桌面，MCP 只发起指定传输或导入导出。 | `read_private_key_file`、`local_file_list`、`local_file_walk`、`copy_remote_files_to_os_clipboard` |
| 远端文件、编辑器与 hosts | `file.*`、`hosts.*` | 文本按版本读写，hosts 使用同一并发保护。编辑器状态留在桌面。 | `file_list`、`file_open_text`、`file_probe_text`、`file_read`、`file_write`、`file_create`、`file_copy`、`file_rename`、`file_permissions`、`file_chmod`、`file_delete` |
| 文件传输 | `file.upload`、`file.download` | 使用目标服务器授权，用户在桌面指定文件或保存位置。任务状态与取消走统一接口。 | `file_download`、`file_upload`、`file_transfer_cancel` |
| 应用退出 | `desktop.exit` | 请求桌面显示退出确认，保留未保存提示。 | `force_exit_app` |

## 接入与回归

1. 在注册表定义参数、授权目标、风险、依赖、helper 和本机类别。只有经过审查的服务器只读摘要可以使用 `Read`。明确哪些字段是模型提出的参数，哪些只能由用户在桌面填写。服务器操作不得从 MCP 参数读取本机脚本、密钥或 CA 的标识。
2. 在 `src-tauri/src/management` 内复用相应业务接口，计划和执行都检查资源身份与版本。输出采用允许字段列表。返回错误前去除敏感上下文，查询与计划均不得隐式安装 helper。
3. 更新上表，新增模块需要补入口。应用商店内复用既有适配器的模板沿用 `store.*` 或 `compose.*`。新业务动作要在注册表显式定义。
4. 为权限、跨目标拒绝、自动同意与人工核对的边界、影响预览、失败后的回读和脱敏补测试。运行 `npm test` 和 `cargo test --locked --manifest-path src-tauri/Cargo.toml --lib`。命令清单测试只检查分类，业务效果需用对应模块的测试验证。
