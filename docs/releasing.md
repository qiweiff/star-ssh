# StarSSH 版本发布

| 操作 | GitHub 上的结果 |
| --- | --- |
| 推送至 `main`、提交 Pull Request 或手动运行 [CI](../.github/workflows/ci.yml) | 类型检查、前端测试和构建、Go 测试、Rust 与集成测试 |
| 手动运行 [Verify updater signing](../.github/workflows/verify-updater.yml) | 在 `main` 上签署固定测试文本并验签，不打包、不上传产物、不发布版本 |
| 每日或手动运行 [Check for Nginx updates](../.github/workflows/nginx-update.yml) | 校验 Nginx 主线版源码，双架构构建及测试通过后创建草稿 PR |
| 手动运行 [Release standalone Nginx](../.github/workflows/nginx.yml) | 默认只构建并测试，勾选 `publish` 后才会签名并发布独立版 Nginx |
| 手动运行 [Release](../.github/workflows/release.yml) | 完整检查、桌面端打包、同步服务打包和两种架构的容器启动测试。临时产物保存 3 天，不推送镜像，不创建标签或 Release |
| 推送符合规则的版本标签 | 发布两个安装包、同步服务压缩包、`compose.yaml`、`SHA256SUMS` 和对应的 GHCR 镜像。正式版还会发布含签名的 `latest.json` 并更新镜像的 `latest` 标签 |

## 版本号

应用使用三段数字版本。更新 [package.json](../package.json)、[tauri.conf.json](../src-tauri/tauri.conf.json) 和 [Cargo.toml](../src-tauri/Cargo.toml) 后同步更新 npm、Cargo 锁文件。helper 的 schema 只随协议或行为变化更新。

在仓库根目录运行 `node scripts/check-release.mjs` 可查看当前正式标签。可选参数用于检查计划中的标签，例如 `node scripts/check-release.mjs v0.1.0-beta.1`。这些命令仅在本地核对版本。

- 正式标签为 `v主版本.次版本.修订号`，例如 `v0.1.0`。
- 预发布追加 `-alpha.N`、`-beta.N` 或 `-rc.N`，序号从 1 开始。发布页标记为预发布，附件名含完整版本。安装包内部沿用三段数字版本，测试同一版本的不同预发布包时要同时核对文件名和校验值。

## 首次配置应用内更新

正式版使用 [Tauri 更新签名](https://v2.tauri.app/plugin/updater/#signing-updates)。在受信任的电脑上用 `npm run tauri -- signer generate -w <仓库外的密钥路径>` 生成一次密钥，交互设置强密码。离线备份私钥和密码。丢失私钥会导致现有用户无法继续通过应用内更新升级。

在仓库 **Settings → Secrets and variables → Actions** 配置下列值。不要将私钥或密码粘贴到代码、构建日志、Issue 或聊天中。

| 类型 | 名称 | 内容 |
| --- | --- | --- |
| Variable | `STAR_SSH_UPDATER_PUBKEY` | 公钥 `.pub` 文件中的单行文本 |
| Secret | `TAURI_SIGNING_PRIVATE_KEY` | 私钥文件内容 |
| Secret | `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 私钥密码 |

保存或更换配置后，在 **Actions → Verify updater signing → Run workflow** 选择 `main`。工作流使用 Tauri 签署固定的测试文本，再用 Minisign 和仓库公钥验证签名。若签名失败，检查私钥及密码。若验签失败，检查公钥是否与私钥配对。

正式标签触发打包时，Windows 和 Ubuntu 只接收公钥。Ubuntu 容器使用同名构建参数。私钥和密码只提供给桌面正式发布、手动验签和手动发布 Nginx 独立版的签名步骤。正式发布前还会用相同的验签脚本核对两个安装包的签名和版本号，任一检查失败都会中止发布。请限制能推送版本标签和修改工作流的人员。

`scripts/sign-update.mjs` 使用锁定的 Tauri CLI 为每个平台最终文件签名，签名绑定应用版本。生成的 `latest.json` 包含两个安装包的下载地址和签名。客户端从 [最新正式版的清单](https://github.com/qiweiff/star-ssh/releases/latest/download/latest.json) 读取更新。首次支持该机制的正式版需要手动安装一次，后续仅接受版本号更高的正式版。预发布和手动运行 Release 生成的安装包不使用签名密钥，也不启用自动安装。

## 同步服务和 GHCR

首次发布前确认仓库允许 GitHub Actions 使用 `packages: write`。正式标签和预发布标签都会生成对应版本的 `ghcr.io/qiweiff/star-ssh-sync` 镜像。首次推送后，在 GitHub 的 Packages 中打开该镜像，进入 Package settings，将可见性设为 Public，再从未登录的 Docker 环境拉取并验证。公开仓库不会自动公开镜像。参见 [GitHub 的包可见性说明](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility)。

在 Linux 仓库根目录运行 `bash scripts/package-sync.sh` 可生成 `tmp/sync-release/`。需要 Go、Node.js、Cargo、GNU tar、gzip 和 Docker Compose。两个压缩包均含可执行文件、部署文档和许可声明。Release 附件使用同版本镜像，仓库里的 [Compose 模板](../backend/deploy/compose.yaml) 跟随最新正式版。容器构建直接解压对应的二进制包，并在临时数据目录中检查 `/health`。

## 每日检查内置 Nginx

[Check for Nginx updates](../.github/workflows/nginx-update.yml) 计划每天北京时间 03:17 运行，也可以在 Actions 里选择 `main` 手动运行。检查跟随 [nginx.org 主线版](https://nginx.org/en/download.html)。服务器上正在使用的 Nginx 不受影响。

1. 发现更高版本时，下载源码及其签名，使用隔离的 GnuPG 目录和[固定的开发者公钥指纹](../scripts/nginx-update.mjs)验签，再计算 SHA-256。上游更换签名者时，先核对 [Nginx 开发者公钥](https://nginx.org/en/pgp_keys.html) 再调整指纹。
2. 在只读任务中仅更新 `scripts/nginx/sources.txt` 的 Nginx 行，编译并运行 Linux amd64、arm64 两个程序，在 amd64 上运行带 Nginx 的 helper 测试。验签、构建或测试失败时不会创建分支。
3. 测试通过后，独立任务用相同的提交、版本和摘要创建 `feature/nginx-<版本>` 分支并提交草稿 PR。同版本已有 PR 时跳过，包括主动关闭的 PR。构建过程中如 `main` 更新，下一次检查会从最新提交重新验证。
4. 仓库的 **Settings → Actions → General → Workflow permissions** 保留默认只读权限，并勾选 **Allow GitHub Actions to create and approve pull requests**。工作流只创建草稿。按 [GitHub 的令牌规则](https://docs.github.com/en/actions/concepts/security/github_token)，如果 PR 上出现 **Approve and run workflows**，维护者需确认改动后放行 CI。三项检查通过后按贡献流程合并。下次正式打包会使用更新后的配方。

## 独立发布 Nginx

- 官方源的版本列表由桌面端直接读取。只有更新 StarSSH 扩展模块或独立构建时才需要这个工作流。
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
