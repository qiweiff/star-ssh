# StarSSH 版本发布

| 操作 | GitHub 上的结果 |
| --- | --- |
| 推送至 `main`、提交 Pull Request 或手动运行 [CI](../.github/workflows/ci.yml) | 类型检查、前端测试和构建、Go 测试、Rust 与集成测试 |
| 手动运行 [Verify updater signing](../.github/workflows/verify-updater.yml) | 在 `main` 上签署固定测试文本并验签，不打包、不上传产物、不发布版本 |
| 每日或手动运行 [Check for Nginx updates](../.github/workflows/nginx-update.yml) | 校验 Nginx 主线版源码，双架构构建及测试通过后创建草稿 PR。三项 CI 通过后自动合并，单独签名发布 Nginx |
| 手动运行 [Release standalone Nginx](../.github/workflows/nginx.yml) | 默认只构建并测试，勾选 `publish` 后才会签名并发布独立版 Nginx |
| 手动运行 [Release](../.github/workflows/release.yml) | 完整检查、桌面端打包、同步服务打包和两种架构的容器启动测试。临时产物保存 3 天，不推送镜像，不创建标签或 Release |
| 推送符合规则的版本标签 | 发布两个安装包、同步服务压缩包、`compose.yaml`、`SHA256SUMS` 和对应的 GHCR 镜像。正式版还会发布含签名的 `latest.json` 并更新镜像的 `latest` 标签 |

## 版本号

应用使用三段数字版本。更新 [package.json](../package.json)、[tauri.conf.json](../src-tauri/tauri.conf.json) 和 [Cargo.toml](../src-tauri/Cargo.toml) 后同步更新 npm、Cargo 锁文件。helper 的 schema 只随协议或行为变化更新。

在仓库根目录运行 `node scripts/check-release.mjs` 可查看当前正式标签。可选参数用于检查计划中的标签，例如 `node scripts/check-release.mjs v0.1.0-beta.1`。这些命令仅在本地核对版本。

- 正式标签为 `v主版本.次版本.修订号`，例如 `v0.1.0`。
- 预发布追加 `-alpha.N`、`-beta.N` 或 `-rc.N`，序号从 1 开始。发布页标记为预发布，附件名含完整版本。安装包内部沿用三段数字版本，测试同一版本的不同预发布包时要同时核对文件名和校验值。

## 下次大版本升级

清单以 v0.2.9 为基线。先确定最低支持版本和升级顺序，备份各设备的配置、同步服务数据和远端证书。用副本验证迁移、重复执行和失败恢复，再删除相应的兼容代码。未迁移的设备、历史版本或外部脚本仍可能写回旧格式。

### 连接、分组和 MCP

- [ ] **统一连接的分组格式。** 在 [connection_groups.rs](../src-tauri/src/connection_groups.rs)、[同步读写](../src-tauri/src/config_sync/local.rs) 和 [前端分组](../src/utils/connections.ts) 中统一表示所有分组及其独立排序。迁移首组的 `group` 和 `order`、本机的 `extraGroups`、同步的 `extraGroupIds`，以及 v0.2.3 为兼容 v0.2.2 新增的 `defaultGroupOrder`。验证单组、多组、同时加入默认组和自定义组的 JSON 导入导出与拖拽排序。
- [ ] **清理旧客户端回写。** v0.2.0 和 v0.2.1 可能只改首组，把其余同步 ID 原样写到本机。先用 `_sync_group_ids.json` 还原，无法解析的 ID 不按名称猜测。再删除 [read_connection_document](../src-tauri/src/saved_connections.rs) 中的还原分支、`restore_local_extras` 和 `StoredGroups` 对重复首组、残留默认组位置的特殊处理。导入时仍要拒绝无法解析的分组引用。
- [ ] **迁移分组列表顺序。** [read_custom_groups](../src-tauri/src/saved_connections.rs) 会修复 `_groups.json` 中缺失或重复的空字符串。迁移时保留第一个默认组位置，缺失时置顶，并还原同步记录的 `beforeUngrouped`。新格式只保留一个默认组，区分新建空配置与损坏文件，每条连接仍至少属于一个组。
- [ ] **区分同名授权。** 保留内置目标 `builtin:default` 和自定义目标 `group:<id>` 的身份。迁移名为「默认分组」的自定义组及其授权，确认导入和同步不会重新引入歧义，再移除 [connectionGroupLabel](../src/utils/connections.ts) 与 [group_label](../src-tauri/src/ai_ssh.rs) 的「默认分组（自定义）」分支。不得合并成员或转授 ID。
- [ ] **更新两个生成入口的提示。** 在 [McpGroupNotice.tsx](../src/components/McpGroupNotice.tsx) 移除 v0.2.8 及更早版本的升级警告，保留当前及以后加入分组的服务器都在授权范围内的说明。同步更新 [MCP 中文](ssh-mcp.md) / [英文](ssh-mcp.en.md) 和 [入门中文](getting-started.md) / [英文](getting-started.en.md) 中关于旧版分组的提示。

### 同步协议和历史数据

- [ ] **退役 v0.1.x 专用提示。** [服务端](../backend/internal/syncv3/server.go) 的 `POST /v2/*path` 只返回 HTTP 426。移除这条路由时，同步调整 [路由测试](../backend/internal/syncv3/changes_test.go)、[客户端](../src-tauri/src/config_sync/account.rs) 对 404 和 426 显示的 v0.2.0 提示和后端 [中文](../backend/README.md) / [英文](../backend/README_EN.md) 升级说明。保留地址错误和协议不匹配的诊断。若新旧格式不能互读，应先隔离旧客户端的写入，仅删除 v2 提示无法阻止旧版通过 v3 同步。
- [ ] **验证所有写回路径。** 检查 [同步引擎](../src-tauri/src/config_sync/engine.rs) 的基线、待提交批次、冲突、历史恢复和本机未完成的写入。扩展 [双设备测试](../src-tauri/src/config_sync/tests.rs)，覆盖离线重连、分组改名和删除、组内排序、新设备手动授权、本机停用及全局撤销。移出分组后该组 ID 不能继续访问这台服务器，恢复历史不能重新启用已撤销的 [MCP 授权](../src-tauri/src/config_sync/mcp.rs)。

### 远端证书和 helper

- [ ] **迁移缺少 `settings` 的旧证书。** v0.2.6 引入统一签发流程。对旧公网证书和 Cloudflare 源站证书，核对原颁发机构、测试环境、账户、HTTP 端口、DNS 凭据和续期计划。检查 `resolveACMECA` 支持的旧别名、LiteSSL 和 Buypass 记录，无法等价迁移时提示重新配置，不能静默改用其他 CA。自签和外部证书无需补齐这些设置。
- [ ] **合并旧续期分支。** 验证 HTTP、Cloudflare DNS 和源站证书能通过 `renew`、定时任务 `renew-due` 正常续期后，移除 [site_certs_acme.go](../helper/site_certs_acme.go) 中 `renewPublicCertificate` 的旧分流和 `saveAutoRenewConfig` 针对无 `settings` 记录的 HTTP 端口回填。同步清理[验证方式推断](../src/utils/siteCerts.ts)和[表单回填](../src/components/site-certs/certRequest.ts)中的旧记录处理。[新版签发](../helper/site_certs_managed.go) 仍用 `cloudflareDns` 标记直接填写 Token 的方式，保留该能力和共享的签发代码。
- [ ] **核实脚本后退役旧命令。** [桌面端](../src-tauri/src/site_certs/certificates.rs) 已改用 `issue-managed`。检查 [helper](../helper/site_certs_cert.go) 的 `issue-public`、`issue-dns`、`issue-origin`，以及 `record-save` 写出无 `settings` 的公网或 Cloudflare 源站证书记录的路径。迁移外部调用后清理旧参数、[旧命令专用的失败处理](../src-tauri/src/site_certs/progress.rs) 和对应测试。保留自签证书使用的 `record-save`。变更 helper 行为时更新 `helper/schema-version.txt` 并重建双架构资源。

### 容易误删的现用逻辑

- **存储与同步。** HTTP 已使用 `/v3`，但 `data/v2/sync.sqlite`、`v2_master_key`、`_sync_v2_*` 和含 `v2` 的密钥派生标识仍在用。沿用原数据库、密钥和 [数据挂载](../backend/docker-compose.yml)，不要按版本字样批量改名或删除。
- **本机配置与 SSH。** 保留[偏好设置](../src-tauri/src/preferences.rs)缺字段时的默认值和已关闭的选项、[工作区存储](../src/utils/appStorage.ts)的 `star-ssh:v1:` 前缀、[已知主机指纹](../src-tauri/src/config_sync/host_keys.rs)的核对及导入后待确认状态。[SSH 后台服务](../src-tauri/src/ssh_service.rs) 的 v3 端点隔离旧进程，[验证窗口](../src-tauri/src/keyboard_interactive.rs) 的 v2 文件仍供独立 MCP 进程定位桌面端。
- **远端环境。** [helper 版本检查](../src-tauri/src/helper_transfer.rs) 负责更新旧协议、拦截较新协议，安装流程仍调用 `system-info`。旧版安装的 [Nginx](../helper/site_certs_nginx.go) 可能没有 `.source`，不能据此判为未安装。保留第三方工具和系统差异处理，例如 [Docker 事件缺字段](../helper/site_certs_docker.go) 和 [SFTP 文件替换](../src-tauri/src/file_replace.rs)。

## 首次配置应用内更新

正式版使用 [Tauri 更新签名](https://v2.tauri.app/plugin/updater/#signing-updates)。在受信任的电脑上用 `npm run tauri -- signer generate -w <仓库外的密钥路径>` 生成一次密钥，交互设置强密码。离线备份私钥和密码。丢失私钥会导致现有用户无法继续通过应用内更新升级。

在仓库 **Settings → Secrets and variables → Actions** 配置下列值。不要将私钥或密码粘贴到代码、构建日志、Issue 或聊天中。

| 类型 | 名称 | 内容 |
| --- | --- | --- |
| Variable | `STAR_SSH_UPDATER_PUBKEY` | 公钥 `.pub` 文件中的单行文本 |
| Secret | `TAURI_SIGNING_PRIVATE_KEY` | 私钥文件内容 |
| Secret | `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 私钥密码 |

保存或更换配置后，在 **Actions → Verify updater signing → Run workflow** 选择 `main`。工作流使用 Tauri 签署固定的测试文本，再用 Minisign 和仓库公钥验证签名。若签名失败，检查私钥及密码。若验签失败，检查公钥是否与私钥配对。

正式标签触发打包时，Windows 和 Ubuntu 只接收公钥。Ubuntu 容器使用同名构建参数。私钥和密码只提供给桌面正式发布、手动验签和发布 Nginx 独立版的签名步骤。正式发布前还会用相同的验签脚本核对两个安装包的签名和版本号，任一检查失败都会中止发布。请限制能推送版本标签和修改工作流的人员。

`scripts/sign-update.mjs` 使用锁定的 Tauri CLI 为每个平台最终文件签名，签名绑定应用版本。生成的 `latest.json` 包含两个安装包的下载地址和签名。客户端从 [最新正式版的清单](https://github.com/qiweiff/star-ssh/releases/latest/download/latest.json) 读取更新。首次支持该机制的正式版需要手动安装一次，后续仅接受版本号更高的正式版。预发布和手动运行 Release 生成的安装包不使用签名密钥，也不启用自动安装。

## 同步服务和 GHCR

首次发布前确认仓库允许 GitHub Actions 使用 `packages: write`。正式标签和预发布标签都会生成对应版本的 `ghcr.io/qiweiff/star-ssh-sync` 镜像。首次推送后，在 GitHub 的 Packages 中打开该镜像，进入 Package settings，将可见性设为 Public，再从未登录的 Docker 环境拉取并验证。公开仓库不会自动公开镜像。参见 [GitHub 的包可见性说明](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility)。

在 Linux 仓库根目录运行 `bash scripts/package-sync.sh` 可生成 `tmp/sync-release/`。需要 Go、Node.js、Cargo、GNU tar、gzip 和 Docker Compose。两个压缩包均含可执行文件、部署文档和许可声明。Release 附件使用同版本镜像，仓库里的 [Compose 模板](../backend/deploy/compose.yaml) 跟随最新正式版。容器构建直接解压对应的二进制包，并在临时数据目录中检查 `/health`。

## 每日检查内置 Nginx

[Check for Nginx updates](../.github/workflows/nginx-update.yml) 计划每天北京时间 03:17 运行，也可以在 Actions 里选择 `main` 手动运行。检查跟随 [nginx.org 主线版](https://nginx.org/en/download.html)。服务器上正在使用的 Nginx 不受影响。

1. 发现更高版本时，下载源码及其签名，使用隔离的 GnuPG 目录和[固定的开发者公钥指纹](../scripts/nginx-update.mjs)验签，再计算 SHA-256。上游更换签名者时，先核对 [Nginx 开发者公钥](https://nginx.org/en/pgp_keys.html) 再调整指纹。
2. 在只读任务中仅更新 `scripts/nginx/sources.txt` 的 Nginx 行，编译并运行 Linux amd64、arm64 两个程序，在 amd64 上运行带 Nginx 的 helper 测试。验签、构建或测试失败时不会创建分支。
3. 核对上游许可证与 `licenses/upstream.txt`。只有版本和 SHA-256 变化才能自动提交。GitHub App 为 `feature/nginx-<版本>` 发起草稿 PR。同一版本已有 PR 时跳过，包括主动关闭的 PR。
4. [自动合并脚本](../scripts/nginx-merge.mjs)只处理本次工作流创建的草稿，核对机器人身份、来源分支、原始 `main`、候选提交及其完整文件树。当前 PR 的 `ci.yml` 中 `frontend`、`go`、`desktop` 全部成功后，转为可审查状态，通过受保护分支的正常合并接口执行 squash。跳过、失败、提交被改动或分支过期都会停止自动合并。
5. 核对合并后的提交和文件树，使用[独立发布任务](../.github/workflows/nginx-publish.yml)签名并验证本次测试通过的两个程序。新版本在「证书/网站 → nginx → 切换版本 → StarSSH 独立版」中供用户选择。无需发布桌面版，也不会替换现有服务器上的 Nginx。

### 一次性配置 GitHub App

在仓库所有者账号下创建私有 GitHub App，关闭 Webhook。仓库权限仅选 **Pull requests → Read and write**，保留默认的 **Metadata → Read-only**。安装时只选择本仓库。在 **Settings → Secrets and variables → Actions** 配置以下内容。

| 类型 | 名称 | 内容 |
| --- | --- | --- |
| Variable | `NGINX_APP_CLIENT_ID` | GitHub App 的 Client ID |
| Secret | `NGINX_APP_PRIVATE_KEY` | GitHub App 私钥的完整 PEM，含首尾标记和换行 |

App 的短期令牌用于发起 PR，让 [GitHub 直接运行 PR 检查](https://docs.github.com/en/actions/concepts/security/github_token)。分支推送和合并使用各自任务的 `GITHUB_TOKEN`。保留 `main` 的严格分支保护和三项必需检查，无需管理员豁免或仓库级自动合并。手动运行检查且没有待更新版本时，`verify-app` 会验证令牌和 PR 访问权限，不会创建测试 PR。

要暂停自动更新，可在 Actions 停用 **Check for Nginx updates** 并取消进行中的任务。若 PR 已存在但检查失败，先人工核对差异和失败原因。合并后发布失败可在产物有效期内重跑失败任务，或按下文从最新 `main` 手动构建并发布。已发布的标签不得替换。

## 独立发布 Nginx

- 官方源的版本列表由桌面端直接读取。每日任务会自动发布通过检查的 Nginx 主线更新。需要单独更新扩展模块、首次上架或补发时可手动运行。
- 在 `main` 上运行 **Release standalone Nginx**。默认从 [Dockerfile](../scripts/nginx/Dockerfile) 和 [来源清单](../scripts/nginx/sources.txt) 构建两种架构并运行测试。先核对清单和第三方声明，获得发布授权后勾选 `publish`。工作流复用桌面更新密钥，签名注释绑定完整文件名及专用版本 `0.0.0`。
- 运行 `node scripts/prepare-nginx.mjs --tag` 可查看目标标签，格式为 `nginx-v<版本>-<配方摘要前12位>`。独立版以 GitHub 预发布形式提供，保留桌面端最新正式版及更新清单。已发布的标签不覆盖。
- 更新官方源的验签公钥时，对照 [nginx.org 软件仓库说明](https://nginx.org/en/linux_packages.html) 核验 [公钥文件](../helper/nginx-keys/)，同步更新 helper schema 并重新构建。

## 打包与发布

1. 确认目标提交的 CI 已通过。需要预演时，在 Actions 中选择 **Release → Run workflow**。公开仓库的临时产物也可能被其他用户下载，演练时只使用适合公开的源码和资源。
2. 工作流优先复用配方一致的独立版 Nginx。找不到发布或未配置公钥时，使用 Docker Buildx 和 QEMU 从固定来源构建 amd64 和 arm64 的 Nginx。已下载的资源验签失败会中止打包。两种路径都运行带 Nginx 的 helper 测试。两个打包任务复用相同的资源和哈希清单。中间资源保留 1 天。
3. Windows 生成 x64 NSIS 安装程序，Ubuntu 通过 [22.04 容器](../scripts/ubuntu/Dockerfile)生成 amd64 的 Debian 包。二者都包含 helper、Nginx 和第三方声明。可按[本地打包说明](../CONTRIBUTING.md#本地打包)复现。
4. 决定公开发布时，将版本标签推送到已审查的提交。只有标签触发的发布任务持有仓库内容和包写权限。它检查安装包和服务文件、生成 SHA-256 清单、核对远端标签指向，推送版本镜像后再用 [GitHub CLI](https://cli.github.com/manual/gh_release_create) 创建 Release。仅正式版在 Release 创建成功后更新镜像的 `latest` 标签。桌面更新清单只列桌面安装包。
5. 发布后从 [Releases](https://github.com/qiweiff/star-ssh/releases) 下载全部附件，在同一目录运行 `sha256sum --check SHA256SUMS`，确认每个文件都显示 `OK`。运行 `docker buildx imagetools inspect ghcr.io/qiweiff/star-ssh-sync:<版本标签>` 核对两个 Linux 平台，在隔离目录用发布的编排检查启动、重启和数据持久化。服务开放注册，测试时保持默认回环绑定。Tauri 更新签名与 Windows Authenticode 独立，当前流程未配置 Authenticode。
6. 在隔离的 Windows 和 Ubuntu 测试机上启动上一正式版，确认新包下载和验签成功。「稍后」应保留会话，在「关于」确认安装后再检查重启和新版本号。Ubuntu 的 `.deb` 安装可能需要系统授权。

如果任务失败，先查看对应任务日志。修复源码后使用新版本或新的预发布序号，避免重新指向已公开的标签。
