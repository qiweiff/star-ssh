# 参与 StarSSH 开发

欢迎提交复现步骤、文档修正、测试和代码。提交前请删除真实连接配置、日志、密钥、MCP 连接 ID 和个人信息。涉及漏洞或凭据泄露时，请按[安全说明](SECURITY.md)私下报告。

## 准备环境

| 工具 | 用途 |
| --- | --- |
| Node.js 22.12+ 和 npm | 前端与构建脚本 |
| Rust stable | Tauri 桌面端。Windows 使用 MSVC 工具链 |
| Go 1.22+ | 交叉编译 Linux amd64 和 arm64 的 helper |
| Go 1.26.1+ | 可选同步后端与双设备集成测试，开发全部组件时直接安装此版本即可 |
| Docker Buildx | 从源码构建正式版内置的 Nginx，或通过容器生成 Ubuntu 安装包 |

按 [Tauri 2 环境说明](https://v2.tauri.app/start/prerequisites/) 安装平台依赖。Windows 需要 C++ 构建工具和 WebView2。Ubuntu 需要 WebKitGTK 4.1 开发库，桌面端读写凭据依赖可用的 Secret Service。

在仓库根目录启动桌面端。

```sh
npm ci
npm run tauri dev
```

首次启动会下载依赖并编译两种架构的 helper。日常开发无需 Docker。`npm run dev` 仅启动 Vite，完整界面依赖 Tauri 命令。直接使用 Cargo 时，可先运行 `npm run setup` 准备 helper。若要在开发版中向远端安装 Nginx，先运行 `npm run prepare:resources`，再重启桌面端。

## 改动位置

| 目录 | 内容 |
| --- | --- |
| [src/](src/) | React 界面。工作区布局在 `workspace/`，终端和传输状态在 `hooks/`，样式在 `styles/`，主题在 `theme/` |
| [src-tauri/](src-tauri/) | Rust 的 SSH、SFTP、凭据存储、同步客户端与桌面命令 |
| [helper/](helper/) | 远端 Linux 辅助程序 |
| [backend/](backend/) | 自建同步服务，见[部署说明](backend/README.md) |
| [scripts/](scripts/) | 构建资源、打包和依赖许可声明 |
| [docs/](docs/) | 使用说明、开发约定与设计文档 |

界面改动请查看 [AGENTS.md](AGENTS.md) 和[自动补全规则](docs/autocomplete-guidelines.md)。修改 helper 行为、输出协议或前端依赖的语义时，更新 `helper/schema-version.txt` 并执行 `npm run build:helper`。新增远端数据目录的顶层条目时，在 [data-layout.json](helper/data-layout.json) 声明并通过 `dataLayout` 引用。应用版本由发布流程单独管理。

## 运行检查

按改动范围运行以下命令。helper 测试需要 Linux 或安装了 Go 的 WSL。

```sh
npm run typecheck
npm test
npm exec -- vite build
cargo check --locked --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib
go -C backend test -mod=readonly ./...
go -C helper test -mod=readonly ./...
```

普通 Rust 测试会跳过需要外部程序的用例。Ubuntu 上安装 `openssh-sftp-server` 并准备好后端所需的 Go 工具链后，可以运行与 [CI](.github/workflows/ci.yml) 相同的完整 Rust 测试。它会启动临时 SFTP 子进程和本机回环地址上的 Go 服务。

```sh
export STAR_SSH_TEST_SFTP_SERVER=/usr/lib/openssh/sftp-server
export STAR_SSH_TEST_POSIX_SFTP_SERVER="$STAR_SSH_TEST_SFTP_SERVER"
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib -- --include-ignored
```

在 Linux 上把 `STAR_SSH_TEST_NGINX` 设为与本机架构匹配的 Nginx 可执行文件绝对路径，再运行 `go -C helper test -mod=readonly -count=1 ./...`，可覆盖真实 Nginx 的集成用例。

## 本地打包

执行过 `npm ci` 后，在目标平台运行 `npm run tauri build`。Windows 可用 `npm run tauri build -- --ci --bundles nsis` 只生成 x64 安装程序。Ubuntu 默认生成 `.deb`。安装包位于 `src-tauri/target/release/bundle/`。

打包会运行 `npm run build`，准备 Nginx、helper、[第三方声明](THIRD_PARTY_NOTICES.md) 和前端资源。正式版嵌入 Linux amd64 与 arm64 两种架构的 helper 和 Nginx。

- 第一次构建或缓存失效时，Docker Buildx 需要能运行两种架构的 Linux 容器。下载来源和 SHA-256 见 [sources.txt](scripts/nginx/sources.txt)。如遇 `exec format error`，请按 [Docker 多平台构建说明](https://docs.docker.com/build/building/multi-platform/) 检查模拟器或使用原生构建节点，然后重试 `npm run prepare:resources`。
- 在 Windows 上构建 Ubuntu 包时，启动 Docker Desktop 并切换到 Linux 容器。运行 `npm run build:ubuntu`，脚本会在 Ubuntu 22.04 容器中生成 amd64 安装包并写入 `src-tauri/target/release/bundle/deb/`。
- 标签、发布条件和校验文件见[版本发布流程](docs/releasing.md)。

## 提交改动

每个 Pull Request 尽量集中解决一个问题。说明原来的行为、改动效果、测试平台和已运行的检查。界面改动可以附上使用虚构数据的截图。修改文件写入或会话逻辑时，请同时覆盖错误和中断场景，例如远端文件已被修改、替换失败、SSH 断开后未保存的编辑内容以及后台标签恢复。
