# star-ssh

star-ssh 是基于 Tauri 2、React 19 和 TypeScript 的桌面 SSH 工作台，面向需要同时管理终端、远程文件和服务器运维任务的用户。

## 主要功能

- SSH 连接保存、分组、最近连接和加密同步
- 多标签、多终端 Pane、断线自动重连和工作区恢复
- 远程文件管理、拖拽上传、下载任务和 Monaco 远程编辑器
- 脚本库、Tmux、进程、托管程序、定时任务、环境变量和 hosts 管理
- Docker、端口转发、证书、网站和独立 nginx 管理
- 可按单台服务器或分组授权的 AI / MCP 访问
- `Ctrl+Shift+P` 命令面板及快捷键帮助

新建连接默认关闭远端 helper 传输。终端和常规 SFTP 可以独立使用。需要远端运维面板时，在连接设置的「高级功能」中开启「传输 star-ssh-helper」并重新连接。客户端会按需在 Linux amd64 或 arm64 主机的 `/var/lib/star-ssh/` 下安装和运行辅助程序。

配置同步可选，使用时请填写自己信任的同步服务器。请先阅读[安全与隐私说明](SECURITY.md)，了解本机凭据、远端安装、卸载和 AI 授权范围。

## 开发环境

- Node.js 22.12+
- Rust stable 和 [Tauri 2 平台依赖](https://v2.tauri.app/start/prerequisites/)。Windows 需要 MSVC C++ 构建工具和 WebView2，Linux 需要 WebKitGTK 4.1 开发库和可用的 Secret Service
- Go 1.22+（构建 Linux helper）。可选的[同步后端](backend/README.md)要求 Go 1.26.1+

在仓库根目录启动桌面开发版。首次运行会下载依赖，并交叉编译两种架构的 helper。开发环境无需 Docker。

```powershell
npm ci
npm run tauri dev
```

`npm run dev` 仅启动 Vite。直接用 Cargo 调试时可先运行 `npm run setup` 单独准备 helper。开发版可以在没有 Nginx 二进制的情况下编译和运行。若要从开发版向服务器安装 Nginx，请先运行 `npm run prepare:resources`，再重新启动桌面端。

## 本地检查

```powershell
npm run typecheck
npm test
cargo check --locked --manifest-path src-tauri/Cargo.toml
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib
go -C backend test ./...
```

helper 测试需要 Linux，可在 Linux 或已安装 Go 的 WSL 中运行 `go -C helper test ./...`。设置 `STAR_SSH_TEST_NGINX` 为本机架构的 Nginx 可执行文件绝对路径，可额外运行 Nginx 集成测试。

## 正式构建

在完成 `npm ci` 后运行 `npm run tauri build` 生成安装包，输出目录为 `src-tauri/target/release/bundle/`。构建前会自动执行 `npm run build`，从源码准备 Linux amd64 和 arm64 的静态 Nginx、Go helper、第三方声明和前端产物。Rust 在编译时嵌入二进制，正式版缺少任一架构时构建会失败。

第一次准备 Nginx 或缓存失效时需要 Docker Buildx，构建器必须能执行两种架构的 Linux 容器。下载地址和 SHA-256 校验值见 [sources.txt](scripts/nginx/sources.txt)。若出现 `exec format error`，请按 [Docker 多平台构建说明](https://docs.docker.com/build/building/multi-platform/) 检查模拟器或使用支持目标架构的原生构建节点。修复后运行 `npm run prepare:resources` 重试。

### Ubuntu 安装包

在 Windows 上启动 Docker Desktop，使用 Linux 容器模式，并在仓库根目录运行下面的命令。需要 Node.js 22.12+ 和 Docker Buildx。

```powershell
npm run build:ubuntu
```

此命令在 Ubuntu 22.04 容器中构建 amd64 安装包，自动将 `.deb` 写入 `src-tauri/target/release/bundle/deb/`。首次构建会下载容器镜像和编译依赖。

#### 在 Ubuntu 上编译

在 Ubuntu 22.04 或所支持的最早 Ubuntu 版本上安装构建依赖和上面的开发工具。 [Tauri 的 Debian/Ubuntu 构建依赖](https://v2.tauri.app/start/prerequisites/#linux)

在仓库根目录运行下面两条命令。

```bash
npm ci
npm run tauri build
```

Linux 默认生成 `.deb`，输出在 `src-tauri/target/release/bundle/deb/`。可用 `sudo apt install ./路径/安装包.deb` 安装并解析运行时依赖。

## 项目结构

- `src/`：React 前端、终端、文件管理器和运维面板；工作区渲染、面板操作和布局存储位于 `src/workspace/`，SSH 会话和传输任务位于 `src/hooks/`，样式按功能放在 `src/styles/`，公共主题和面板外观分别在 `base.css`、`panels.css`，组件的状态和响应式规则与组件样式放在同一文件
- `src-tauri/`：Tauri/Rust SSH、SFTP 和系统命令层
- `helper/`：部署到远端的 Go helper
- `backend/`：可选同步后端
- `docs/`：功能规格和开发约定

修改 helper 行为或输出协议时，需要更新 `helper/schema-version.txt` 并重新执行 `npm run build:helper`。

## 数据与安全

- 保存的连接和同步配置由应用数据目录管理。GitHub 首版只支持当前数据格式。应用不会自动转换明文连接、单份 CA 文件或旧工作区布局。
- 配置同步使用账号密码解锁端到端加密的数据，可为账号绑定验证器。应用在前台活跃时每分钟检查更新，也支持立即同步。部署同步后端后，在首台设备注册账号，再在其他设备登录。部署步骤见 [同步后端说明](backend/README.md)。
- 远程编辑器保存前会检测文件是否被外部修改。
- 首次连接和主机指纹变化都会提示确认；变化时展示新旧指纹，拒绝后不修改已保存的指纹。
- SSH 断线时保留未保存的编辑内容，重连后可继续保存。
- 新建文件不会覆盖同名文件；保存、上传和下载先写临时文件，替换失败时保留原文件或恢复副本。
- 键盘、按钮和右键粘贴统一处理，包含换行（包括末尾换行）时需要显式确认。
- 终端输出独立于布局状态，重挂载最多回放约 52 万字符历史；隐藏的进程/Docker 面板暂停轮询。
- 闲置共享 SSH 连接在约 60–75 秒后回收，正在使用的终端、传输和命令不受影响。

不要提交真实连接配置、密钥、恢复码、构建二进制或运行日志。

## 许可证

本项目采用 [Apache License 2.0](LICENSE)。依赖和内置组件的授权信息见[第三方软件声明](THIRD_PARTY_NOTICES.md)。
