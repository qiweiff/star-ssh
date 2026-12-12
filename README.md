<p align="center">
  <img src="public/star-ssh.svg" width="88" alt="">
</p>

<h1 align="center">StarSSH</h1>

<p align="center">在同一个桌面工作区里打开 SSH 终端、编辑远程文件、管理 Linux 服务。</p>

<p align="center">
  <a href="https://github.com/qiweiff/star-ssh/actions/workflows/ci.yml"><img src="https://github.com/qiweiff/star-ssh/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
</p>

<p align="center">
  <a href="https://github.com/qiweiff/star-ssh/releases">下载与版本记录</a> ·
  <a href="#首次连接">首次连接</a> ·
  <a href="SECURITY.md">安全与隐私</a> ·
  <a href="CONTRIBUTING.md">开发与贡献</a> ·
  <a href="README_EN.md">English</a>
</p>

[![深海主题下的 SSH 工作区，左侧浏览远程目录，右侧在终端查看服务状态](docs/screenshots/workspace.png)](docs/screenshots/workspace.png)

*左侧浏览 SFTP 目录，右侧检查容器和服务状态。本文截图取自 StarSSH 前端，主机、文件和终端输出均为演示数据。*

## 下载与安装

在 [GitHub Releases](https://github.com/qiweiff/star-ssh/releases) 查看可用版本。**如果还没有安装包，可以[从源码启动](#从源码启动)。** 使用终端和 SFTP 无需注册账号，也无需安装远端 helper。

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
- **AI / MCP**　在「配置中心 → AI / MCP」管理授权。可为单台主机或整个分组生成连接 ID。获授权的客户端能以对应 SSH 用户身份执行命令和读写文件。

## 按需启用

**远端管理**　新连接默认关闭「传输 star-ssh-helper」。需要相关面板时，在连接的「高级功能」中开启并重新连接。客户端会按需向 Linux amd64 或 arm64 主机的 `/var/lib/star-ssh/` 传输 helper。安装目录需要可写、可执行，部分操作需要额外权限。独立 Nginx 需另行选择安装。详见[远端安装与卸载](SECURITY.md#远端-helper-和-nginx)。

**配置同步**　默认不连接同步服务器。先[部署自己的同步服务](backend/README.md)，备份本机配置，再在「配置同步」中填写服务地址并注册。在其他设备登录同一账号即可同步连接、凭据、分组、脚本、最近连接和 CA 库。支持端到端加密和双重验证。

**数据与授权**　Windows 使用 DPAPI 保护保存的连接，Linux 使用系统钥匙串保存加密密钥。脚本和部分界面状态可能以明文保存。GitHub 版仅支持当前数据格式，旧版明文连接、单份 CA 和工作区布局不会自动迁移。使用分组授权、同步或提交问题前，请阅读[安全与隐私说明](SECURITY.md)。

## 从源码启动

安装 Node.js 22.12+、Rust stable、Go 1.22+ 和 [Tauri 2 平台依赖](https://v2.tauri.app/start/prerequisites/)，在仓库根目录运行以下命令。

```sh
npm ci
npm run tauri dev
```

开发模式会自动构建两种架构的 helper，无需 Docker。正式打包使用 Docker Buildx 从源码构建 Nginx。同步后端可选，需要 Go 1.26.1+。详见[本地检查与打包](CONTRIBUTING.md)和[版本发布流程](docs/releasing.md)。

## 参与项目

欢迎通过 [Issues](https://github.com/qiweiff/star-ssh/issues) 反馈问题或建议。安全问题请[私下报告](SECURITY.md#报告安全问题)。反馈中请移除真实地址、密钥、验证码、连接 ID 和个人信息。

StarSSH 使用 [Apache License 2.0](LICENSE)。依赖和内置组件的授权信息见[第三方软件声明](THIRD_PARTY_NOTICES.md)。
