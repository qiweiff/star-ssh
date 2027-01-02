<p align="center">
  <img src="./public/star-ssh.svg" alt="StarSSH" width="128" />
</p>

<h1 align="center">StarSSH</h1>

<p align="center">
  支持 AI 助手的开源 SSH 客户端。
</p>

<p align="center">
  <a href="./README_EN.md">English</a> | 简体中文
</p>

<p align="center">
  <a href="https://github.com/qiweiff/star-ssh/releases"><img alt="发布版本" src="https://img.shields.io/github/v/release/qiweiff/star-ssh?label=Release&amp;color=087db9" /></a>
  <a href="./LICENSE"><img alt="Apache 2.0" src="https://img.shields.io/badge/License-Apache_2.0-2465aa" /></a>
  <a href="./docs/ssh-mcp.md"><img alt="AI 助手接入指南" src="https://img.shields.io/badge/AI-MCP-6955ae" /></a>
  <a href="#平台"><img alt="Windows · Ubuntu" src="https://img.shields.io/badge/Platforms-Windows_%7C_Ubuntu-475569" /></a>
</p>

<p align="center">
  <a href="https://github.com/qiweiff/star-ssh/releases/latest"><img alt="下载 StarSSH" src="./.github/assets/download-zh.svg" /></a>
</p>

## 概述

StarSSH 把 SFTP 文件管理器和 SSH 终端并排放在同一个窗口里。你可以拖放上传文件，双击编辑远程配置，或在文件夹里右键打开终端。每台服务器都有独立的标签页，切换主机时可以保留当前的工作。

StarSSH 免费使用，无需注册。你可以授权 Codex、Claude Code 或 Cursor 和你同时操作同一台服务器。StarSSH 会按需在后台建立或复用 SSH 连接，无需提前打开终端。

只用终端和文件管理时，服务器有 SSH 和 SFTP 就够了，无需安装常驻程序或开放额外端口。想看资源占用、管理进程或操作 Docker 时，可以为这台服务器开启 Rust 辅助程序。系统查询完成后，程序随即退出。

| 服务器端开销 | Linux amd64 |
| --- | --- |
| 仅使用终端和 SFTP | 无需上传辅助程序 |
| 开启辅助程序 | 一次上传约 12 MiB，版本变化时更新 |
| 查询服务器概览 | 峰值内存约 4.6 MiB，耗时约 8 ms |
| 查询进程列表 | 峰值内存约 4.6 MiB，含约 300 ms 的 CPU 采样 |

数据来自 1 核、512 MiB 测试容器内的 Rust 辅助程序。表中为多轮测量的中位数，未计入 SSH 往返和应用本身的开销。[查看测试方法和新旧版本对比](docs/server-footprint.md)

## 功能

| 功能 | 说明 |
| --- | --- |
| 界面语言 | 支持简体中文、英文、俄文和日文。默认跟随系统，也可以在「StarSSH → 偏好设置 → 通用 → 界面语言」切换，仅保存在本机 |
| 连接管理 | 按名称、主机或分组查找服务器，支持密码、私钥和交互式验证 |
| SSH 终端 | 多标签、多终端、断线重连，支持端口转发和 tmux 会话 |
| SFTP 文件管理 | 拖放上传、下载、查看传输进度、修改权限，右键从当前目录打开终端 |
| 远程编辑 | 多文件编辑、语法高亮和查找替换，保存前检查远端文件是否已被修改 |
| AI 助手 | 为单台服务器或分组授权。管理本机 StarSSH 用[独立的本机 MCP ID](docs/ssh-mcp.md#本机管理)，每次操作都要在桌面确认 |
| 脚本库 | 保存和复用常用命令，在当前终端中运行 |
| Linux 管理 | 查看系统资源、进程和 Docker 日志，管理后台程序、定时任务和环境变量 |
| 网站与证书 | 管理 Nginx 网站、反向代理、负载均衡和证书 |
| 配置同步 | 可同步连接、服务器指纹和服务器或分组的 MCP 连接 ID，在新设备上单独授权。本机 ID 不同步。可用 [Docker Compose 或 Linux 可执行文件](backend/README.md)自建加密同步服务，支持 amd64 和 arm64。服务开放注册，请限制访问来源。 |

界面预览　[连接管理](docs/screenshots/connections.png) · [文件与终端](docs/screenshots/workspace.png) · [远程编辑器](docs/screenshots/editor.png)

## 平台

| 电脑系统 | 运行要求 | 安装包 |
| --- | --- | --- |
| Windows x64 | WebView2 | `.exe` |
| Ubuntu amd64 | Secret Service 钥匙串服务 | `.deb` |

从 [GitHub Releases 下载正式版](https://github.com/qiweiff/star-ssh/releases/latest)，安装在自己的电脑上。正式版默认每天检查一次更新，在后台下载并验证安装包，等你确认后再安装并重启。

第一次使用时，点「新建连接」，填写服务器地址、端口和账号，选择认证方式。点「仅连接」即可试用，核对服务器指纹后继续。[安装和首次连接图解](docs/getting-started.md)

## AI 助手

在「配置中心 → AI / MCP」复制配置，为测试机生成一个只读 ID。你可以先让助手查 Docker、网站、证书或集群状态。需要部署时，再选择允许的操作。点击右下角的铃铛或打开「AI / MCP → 操作记录」，核对目标和参数后同意或拒绝。

服务器和分组 ID 可在「管理权限」中开启[自动同意管理请求](docs/ssh-mcp.md#自动同意管理请求)。默认关闭，仅在本机生效。需要选择本机资源、补充字段或输入确认内容时，仍需手动核对。

例如「在测试机安装 Redis，只监听服务器本机，转发到我电脑的 16379 端口。先给我看计划，确认后检查能否连通。」

授权并审批后，StarSSH 在后台[管理端口转发](docs/ssh-mcp.md#后台端口转发)。保持 StarSSH 运行即可，无需打开服务器终端或开启原始 SSH / SFTP。另行启用原始 SSH / SFTP 后，助手可直接用登录账号执行命令和读写文件。

[Codex](docs/ssh-mcp.md#codex) · [Claude Code](docs/ssh-mcp.md#claude-code) · [Cursor](docs/ssh-mcp.md#cursor) · [授权与撤销](docs/ssh-mcp.md#授权范围与撤销)

## 服务器管理

在连接的「高级功能」里开启「传输 star-ssh-helper」并重新连接，即可使用需要辅助程序的面板。支持 Linux amd64 和 arm64。系统信息和进程查询结束后，辅助程序会退出。

**多台电脑管理同一台服务器时，建议都升级到 v0.2.32 或更高版本。** 远端辅助程序更新到协议 130 后，旧客户端会停用依赖它的管理功能，终端和 SFTP 仍可使用。

内置 Nginx 随客户端提供，选择安装时才单独上传。关闭传输会保留已上传的文件。部署的网站、托管程序和端口转发会产生各自的资源开销。[安装条件与清理方法](SECURITY.md#远端-helper-和-nginx)

## 参与贡献

欢迎[反馈问题或建议](https://github.com/qiweiff/star-ssh/issues/new/choose)，也可以[查看已有 Issue](https://github.com/qiweiff/star-ssh/issues)。从源码运行、构建和测试请参阅[贡献指南](CONTRIBUTING.md)。安全问题请[私下报告](SECURITY.md#报告安全问题)。

## 许可证

StarSSH 使用 [Apache License 2.0](LICENSE)。随附组件的许可信息见[第三方声明](THIRD_PARTY_NOTICES.md)。
