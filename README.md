<p align="center">
  <img src="public/star-ssh.svg" width="80" alt="">
</p>

<h1 align="center">StarSSH · 支持 AI 助手的开源 SSH 客户端</h1>

<p align="center">用现有 SSH 服务完成终端操作、SFTP 文件传输和远程编辑，服务器无需额外安装常驻程序。</p>

<p align="center">
  <a href="https://github.com/qiweiff/star-ssh/releases/latest">下载正式版</a> ·
  <a href="#首次连接">首次连接</a> ·
  <a href="docs/server-footprint.md">服务器占用实测</a> ·
  <a href="docs/ssh-mcp.md">AI 接入指南</a> ·
  <a href="README_EN.md">English</a>
</p>

**StarSSH** 在 Windows 和 Ubuntu 桌面上运行。左侧用 SFTP 浏览服务器文件，右侧用 SSH 终端运行命令。双击文件就能编辑，保存前会检查远端内容是否已被修改。

- **服务器端轻量、低侵入**　日常 SSH 和 SFTP 无需开放额外端口或部署管理面板。可选的系统信息和进程查询按需运行，查询完成后退出。[查看服务器占用实测](docs/server-footprint.md)
- **AI 复用 SSH 会话**　内置本地 MCP Server，让 Codex、Claude Code、Cursor 等 AI 客户端按授权访问服务器。SSH 密码、私钥和动态验证码无需粘贴到对话中。

*StarSSH is an open-source SSH and SFTP client for Windows and Linux (Ubuntu) with a built-in MCP server for AI agents. It keeps the server footprint small by using your existing SSH service without a persistent remote agent.*

[![StarSSH 深海主题下的 SSH 终端和 SFTP 文件管理器，左侧浏览远程目录，右侧查看容器状态](docs/screenshots/workspace.png)](docs/screenshots/workspace.png)

*截图使用演示主机、文件和终端输出。*

## 服务器需要安装什么？

| 使用场景 | 服务器上的变化 |
| --- | --- |
| 打开 SSH 终端、用 SFTP 传文件或编辑文本 | 新建连接默认关闭 helper 传输。只需可登录的 SSH 账号，文件功能需要服务器支持 SFTP。 |
| 让 AI 使用已有连接 | MCP 服务和 SSH 网关运行在你的电脑上。服务器无需部署 AI 服务。命令和文件操作使用该 SSH 账号的权限。 |
| 查看系统信息、进程列表，使用 Docker 或网站面板 | 为该连接开启 helper 后，StarSSH 通过 SFTP 上传一个 Linux 可执行文件，再通过 SSH 调用。查看信息的命令执行完即退出。 |
| 托管网站、运行程序或配置转发 | 按你的操作写入配置、启动服务或监听端口。独立 Nginx 需要另外安装。 |

**[v0.1.1 服务器端实测](docs/server-footprint.md)**　在 1 核、512 MiB 的 Debian 12 容器中，普通 SSH 和 SFTP 会话没有创建 StarSSH 数据目录。启用 helper 后，远端文件合计 **7.49 MiB**，空闲时未观察到常驻 helper。整个容器空闲时平均使用单核的 **0.013%**，每 2.5 秒查询一次进程列表时为 **0.53%**。两种情况各测了 60 秒，实际开销随服务器负载和进程数变化。

## 如何让 AI 通过 SSH 管理服务器？

StarSSH 提供本地 [Model Context Protocol（MCP）服务](docs/ssh-mcp.md)，模型由你选择的 AI 客户端提供。桌面终端与 AI 可以共享已认证的 SSH 连接，各自使用独立通道。

1. 保存一台测试主机的连接，在「配置中心 → AI / MCP → MCP 配置」复制本机配置。
2. 按[接入指南](docs/ssh-mcp.md)配置支持 stdio 的客户端，在「连接 ID」中为这台主机生成 ID。
3. 在可信客户端里试一次状态查询，把下方占位符替换为这个 ID。首次成功查询会启动[本机 SSH 网关](docs/ssh-mcp.md#验证连接)。

> 只调用 StarSSH 的 `ssh_session_status` 查询 `<连接 ID>`。告诉我有没有可复用的连接，不要新建会话或运行远程命令。

如需查看远程日志，客户端还要能调用本机的 `ssh` 等工具。授权后，它能以该账号的权限执行命令和读写文件。请优先使用权限受限的单机账号，了解[分组授权与撤销方式](SECURITY.md#ai--mcp-授权)后再扩大范围。

## 下载与安装

前往 [GitHub Releases 下载最新正式版](https://github.com/qiweiff/star-ssh/releases/latest)，或[从源码启动](#从源码启动)。桌面界面当前为简体中文。

| 桌面平台 | 在版本附件中选择 | 安装方式 |
| --- | --- | --- |
| Windows x64 | `star-ssh_*_x64-setup.exe` | 核对校验值后运行安装程序，需要 WebView2 |
| Ubuntu amd64 | `star-ssh_*_amd64.deb` | 在下载目录运行 `sudo apt install ./文件名.deb`，桌面环境需提供 Secret Service |

下载同一版本的 `SHA256SUMS`。在 PowerShell 中用 `Get-FileHash .\文件名.exe -Algorithm SHA256` 对照对应行。在 Ubuntu 上将两个文件放在同一目录，运行 `sha256sum --check --ignore-missing SHA256SUMS`，确认目标包的结果为 `OK`。

**应用内更新**　首次安装支持更新的正式版后，StarSSH 默认在启动时从 GitHub Releases 检查并下载新正式版。签名验证通过后，可选择「安装并重启」或「稍后」。稍后可从「配置中心 → 关于」继续安装或重试。重启会断开 SSH 会话，请先保存工作并等文件传输完成。Ubuntu 可能提示授权安装。

可在「偏好设置」关闭「启动时自动检查并下载更新」。未嵌入更新公钥的开发构建、手动工作流产物和预发布版仅支持手动查看版本。

## 首次连接

1. 在「配置中心 → 连接管理」点击「新建连接」，填写主机、端口和用户名。按服务器要求选择密码、私钥或键盘交互认证。
2. 选择「仅连接」试用，或选择「保存并连接」以便下次使用。首次连接时，通过可信渠道核对服务器指纹。
3. 在右侧终端执行命令，在左侧文件管理器双击文本文件打开编辑器。保存前会检查远程文件是否发生变化。按 `Ctrl+Shift+P` 打开命令面板。
4. 要连接另一台主机，点击左上角的星标返回配置中心。每台主机都有独立的工作区，可在两侧的「+」菜单中添加面板。

| 连接管理 · 纸白主题 | 远程编辑器 · 鸢尾主题 |
| --- | --- |
| [![按用途分组和搜索已保存连接](docs/screenshots/connections.png)](docs/screenshots/connections.png) | [![在 Monaco 中编辑远程 Go 文件](docs/screenshots/editor.png)](docs/screenshots/editor.png) |

## 工作区能做什么

- **终端与传输**　多标签和多终端、断线重连、工作区恢复、动态验证码、端口转发、拖拽上传和下载任务。粘贴多行命令前会要求确认。
- **远程开发**　使用 Monaco 编辑文件，断线时保留未保存的内容。通过脚本库复用常用命令，用 Tmux 管理持久会话。
- **服务器运维**　查看进程和 Docker 日志，管理 systemd 或 OpenRC 程序、Cron、hosts 和环境变量。
- **网站与证书**　管理独立 Nginx、反向代理、负载均衡组和证书。部署工作流可以通过 [helper 命令行切换后端](docs/nginx-upstream-cli.md)。

## 可选组件与数据

**远端管理**　在连接的「高级功能」中开启「传输 star-ssh-helper」并重新连接。客户端会按需向 Linux amd64 或 arm64 主机的 `/var/lib/star-ssh/` 传输 helper。安装目录需要可写、可执行，部分操作需要额外权限。关闭传输不会删除已安装的文件或停用托管服务。详见[远端安装与卸载](SECURITY.md#远端-helper-和-nginx)。

**配置同步**　日常使用无需注册账号，默认不连接同步服务器。先[部署自己的同步服务](backend/README.md)，备份本机配置，再在「配置同步」中填写服务地址并注册。在其他设备登录同一账号即可同步连接、凭据、分组、脚本、最近连接和 CA 库。支持端到端加密和双重验证。

**数据与授权**　Windows 使用 DPAPI 保护保存的连接，Linux 使用系统钥匙串保存加密密钥。脚本和部分界面状态可能以明文保存。GitHub 版仅支持当前数据格式，旧版明文连接、单份 CA 和工作区布局不会自动迁移。使用分组授权、同步或提交问题前，请阅读[安全与隐私说明](SECURITY.md)。

## 从源码启动

安装 Node.js 22.12+、Rust stable、Go 1.22+ 和 [Tauri 2 平台依赖](https://v2.tauri.app/start/prerequisites/)，在仓库根目录运行以下命令。

```sh
npm ci
npm run tauri dev
```

开发模式会自动构建两种架构的 helper，无需 Docker。正式打包使用 Docker Buildx 从源码构建 Nginx。同步后端可选，需要 Go 1.26.1+。详见[本地检查与打包](CONTRIBUTING.md)和[版本发布流程](docs/releasing.md)。

## 参与项目

查看 [CI 构建状态](https://github.com/qiweiff/star-ssh/actions/workflows/ci.yml) 或阅读[贡献指南](CONTRIBUTING.md)。欢迎通过 [Issues](https://github.com/qiweiff/star-ssh/issues) 反馈问题或建议。安全问题请[私下报告](SECURITY.md#报告安全问题)。反馈中请移除真实地址、密钥、验证码、连接 ID 和个人信息。

StarSSH 使用 [Apache License 2.0](LICENSE)。依赖和内置组件的授权信息见[第三方软件声明](THIRD_PARTY_NOTICES.md)。
