# 参与 StarSSH 开发

[提交改动](#提交改动) · [准备环境](#准备环境) · [改动位置](#改动位置) · [运行检查](#运行检查) · [本地打包](#本地打包)

欢迎[反馈问题](https://github.com/qiweiff/star-ssh/issues/new/choose)、修正文档、补充测试或提交代码。只改文档时，可以直接按下面的流程提交，无需搭建桌面开发环境。

公开内容前，请删除真实连接配置、日志、密钥、MCP 连接 ID 和个人信息。涉及漏洞或凭据泄露时，请按[安全说明](SECURITY.md#报告安全问题)私下报告。

## 提交改动

StarSSH 采用 GitHub Flow。`main` 是唯一的长期分支，所有改动都通过 Pull Request（PR）合并。分支保护同样适用于管理员，禁止直接推送、强制推送或删除 `main`。

### 1. 从最新的 main 创建工作分支

第一次贡献时，先 [Fork StarSSH](https://github.com/qiweiff/star-ssh/fork)，再把下面的 `YOUR-NAME` 换成你的 GitHub 用户名。`origin` 指向你的 Fork，`upstream` 指向 StarSSH 原仓库。

```sh
git clone https://github.com/YOUR-NAME/star-ssh.git
cd star-ssh
git remote add upstream https://github.com/qiweiff/star-ssh.git
```

如果你有写入权限且直接克隆了原仓库，可跳过上面的步骤，并把下文命令中的 `upstream` 换成 `origin`。

每次贡献用一个短期分支，只解决一个问题。新功能用 `feature/*`，修复用 `fix/*`，文档用 `docs/*`，重构用 `refactor/*`。下面以改进[安装说明](docs/getting-started.md)为例。

```sh
git fetch upstream
git switch --no-track -c docs/install-guide upstream/main
```

### 2. 检查改动并推送

文档改动请预览排版并检查链接。代码改动请先[准备环境](#准备环境)，再按改动范围[运行检查](#运行检查)。修改文件写入或会话逻辑时，请覆盖远端文件被修改、替换失败、SSH 断开时有未保存内容、后台标签恢复等场景。

提交前核对暂存内容。使用本仓库的 [Agent 工作流程](AGENTS.md#分支与合并流程)时，请子 Agent 独立审查，修复问题并复查通过后再提交。手动贡献无需使用 AI 工具。

```sh
git add -- docs/getting-started.md
git diff --cached
git diff --cached --check
git commit -m "补充安装说明"
git push -u origin docs/install-guide
```

### 3. 创建草稿 PR

在 [GitHub 比较页面](https://github.com/qiweiff/star-ssh/compare)，将目标分支设为 `qiweiff/star-ssh` 的 `main`，来源分支选自己的 `docs/install-guide`，再选择 **Create draft pull request**。如果看不到自己的 Fork，请选 **compare across forks**。[从 Fork 创建 PR 的详细步骤](https://docs.github.com/zh/pull-requests/collaborating-with-pull-requests/proposing-changes-to-your-work-with-pull-requests/creating-a-pull-request-from-a-fork)

- 按 [PR 模板](.github/pull_request_template.md)说明原来的问题、改动效果、测试平台和已运行的检查。界面改动可以附上使用虚构数据的截图。
- 如果 GitHub 提示工作流等待批准，请等维护者[批准运行](https://docs.github.com/zh/actions/how-tos/manage-workflow-runs/approve-runs-from-forks)。无需重新提交 PR。
- 如果 `main` 有新提交，在工作分支执行 `git fetch upstream` 和 `git merge --no-commit upstream/main`。如有冲突，解决后用 `git add` 暂存相关文件。按第 2 步重新检查和审查。若 `git status` 显示合并尚待提交，执行 `git commit --no-edit`，最后用 `git push` 更新 PR。

### 4. 通过检查并合并

确认工作分支已同步最新的 `main`，且当前提交的 [GitHub Actions CI](.github/workflows/ci.yml) 三项检查全部通过，再点击 **Ready for review** 通知维护者审查。

| 检查 | 覆盖范围 |
| --- | --- |
| `frontend` | 类型检查、前端测试和构建 |
| `go` | SSH 认证测试服务、Rust Helper 和 Rust 同步后端测试 |
| `desktop` | Linux 双架构打包、同步接口、桌面端、OpenSSH 文件操作和双设备同步测试 |

如需修改，请在同一分支重复检查、审查和推送，等最新一轮 CI 通过。维护者确认后合并 PR，GitHub 不强制要求额外账号批准。

确认 PR 已合并后，切回并更新本地 `main`，再清理工作分支。如已在 GitHub 删除远程分支，跳过最后一行。

```sh
git switch main
git pull --ff-only upstream main
git branch -d docs/install-guide
git push origin --delete docs/install-guide
```

合并不会自动发版。维护者按需为 `main` 上已验证的提交打版本标签，详见[发布流程](docs/releasing.md)。

## 准备环境

| 工具 | 用途 |
| --- | --- |
| Node.js 22.12+ 和 npm | 前端与构建脚本 |
| Rust stable | Tauri 桌面端。Windows 使用 MSVC 工具链 |
| Rust stable、Zig 0.14.1、Perl 和 Make（Linux 或 WSL） | 编译 Linux amd64 和 arm64 的静态 helper，见[构建和测试](docs/helper-rust.md) |
| Go 1.26.1+ | 仅用于桌面端 SSH 认证测试的[独立测试服务](src-tauri/tests/fixtures/)。同步后端使用 Rust 和内嵌的 SQLite，编译时需 C 工具链 |
| Docker Buildx | 从源码构建正式版内置的 Nginx，或通过容器生成 Ubuntu 安装包 |

按 [Tauri 2 环境说明](https://v2.tauri.app/start/prerequisites/) 安装平台依赖。Windows 需要 C++ 构建工具和 WebView2。Ubuntu 需要 WebKitGTK 4.1 开发库，桌面端读写凭据依赖可用的 Secret Service。

在仓库根目录启动桌面端。

```sh
npm ci
npm run tauri dev
```

首次启动会下载依赖并编译两种架构的 helper。日常开发无需 Docker。`npm run dev` 仅启动 Vite，完整界面依赖 Tauri 命令。直接使用 Cargo 时，可先运行 `npm run setup` 准备 helper。开发版可以直接从 Nginx 官方源安装。若要测试离线内置版，先运行 `npm run prepare:resources`，再重启桌面端。

## 改动位置

| 目录 | 内容 |
| --- | --- |
| [src/](src/) | React 界面。工作区布局在 `workspace/`，终端和传输状态在 `hooks/`，样式在 `styles/`，主题在 `theme/` |
| [src-tauri/](src-tauri/) | Rust 的 SSH、SFTP、凭据存储、同步客户端与桌面命令 |
| [helper/](helper/) | 远端 Linux 辅助程序 |
| [backend/](backend/) | 自建同步服务，见[部署说明](backend/README.md)和[兼容性与性能验证](docs/sync-rust.md) |
| [scripts/](scripts/) | 构建资源、打包和依赖许可声明 |
| [docs/](docs/) | 使用说明、开发约定与设计文档 |

界面改动请查看 [AGENTS.md](AGENTS.md) 和[自动补全规则](docs/autocomplete-guidelines.md)。修改 helper 行为、输出协议或前端依赖的语义时，更新 `helper/schema-version.txt` 并执行 `npm run build:helper`。新增远端数据目录的顶层条目时，在 [data-layout.json](helper/data-layout.json) 声明并通过 `dataLayout` 引用。应用版本由发布流程单独管理。

## 界面翻译

新增界面文案时，请同时提供英文、俄文和日文译文。运行 `npm run i18n:sync` 更新词表并填好空项，使用 `npm run i18n:check` 单独检查。该检查也包含在 `npm test` 中。插值、原生消息和运行时切换的写法见 [i18n 维护记录](docs/i18n.md)。

## 运行检查

按改动范围运行以下命令。helper 测试在 Linux 或 WSL 中运行，需要 Rust stable、pkg-config 和 OpenSSL 开发包。

```sh
npm run typecheck
npm test
npm exec -- vite build
cargo check --locked --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib
cargo test --locked --manifest-path backend/Cargo.toml
go -C src-tauri/tests/fixtures test -mod=readonly ./...
cargo test --locked --manifest-path helper/Cargo.toml
```

普通 Rust 测试会跳过需要外部程序的用例。Ubuntu 上安装 `openssh-sftp-server` 并准备好 SSH 测试所需的 Go 工具链后，可以运行与 [CI](.github/workflows/ci.yml) 相同的完整 Rust 测试。它会启动临时 SFTP 子进程和本机回环地址上的 Rust 同步服务。变更同步协议或存储时，请再执行[跨版本读写测试](backend/tests/interop/README.md)。

```sh
export STAR_SSH_TEST_SFTP_SERVER=/usr/lib/openssh/sftp-server
export STAR_SSH_TEST_POSIX_SFTP_SERVER="$STAR_SSH_TEST_SFTP_SERVER"
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib -- --include-ignored
```

Linux amd64 上运行 `bash helper/tests/nginx.sh src-tauri/resources/star-ssh-helper-linux-amd64 src-tauri/resources/nginx-linux-amd64`，可在隔离容器内测试真实 Nginx 和本地 ACME 签发。其他集成测试见[远端 helper](docs/helper-rust.md)。

## 本地打包

执行过 `npm ci` 后，在目标平台运行 `npm run tauri build`。Windows 可用 `npm run tauri build -- --ci --bundles nsis` 只生成 x64 安装程序。Ubuntu 默认生成 `.deb`。安装包位于 `src-tauri/target/release/bundle/`。

打包会运行 `npm run build`，准备 Nginx、helper、[第三方声明](THIRD_PARTY_NOTICES.md) 和前端资源。正式版嵌入 Linux amd64 与 arm64 两种架构的 helper 和 Nginx。

- 第一次构建或缓存失效时，Docker Buildx 需要能运行两种架构的 Linux 容器。下载来源和 SHA-256 见 [sources.txt](scripts/nginx/sources.txt)。如遇 `exec format error`，请按 [Docker 多平台构建说明](https://docs.docker.com/build/building/multi-platform/) 检查模拟器或使用原生构建节点，然后重试 `npm run prepare:resources`。
- 在 Windows 上构建 Ubuntu 包时，启动 Docker Desktop 并切换到 Linux 容器。运行 `npm run build:ubuntu`，脚本会在 Ubuntu 22.04 容器中生成 amd64 安装包并写入 `src-tauri/target/release/bundle/deb/`。
- 标签、发布条件和校验文件见[版本发布流程](docs/releasing.md)。
