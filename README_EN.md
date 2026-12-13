<p align="center">
  <img src="public/star-ssh.svg" width="80" alt="">
</p>

<h1 align="center">StarSSH · Open-source SSH and SFTP client</h1>

<p align="center">A small server footprint and a built-in MCP server for AI agents. Available for Windows and Linux (Ubuntu).</p>

<p align="center">
  <a href="https://github.com/qiweiff/star-ssh/releases/latest">Download</a> ·
  <a href="#first-connection">First connection</a> ·
  <a href="docs/server-footprint.md">Server benchmarks</a> ·
  <a href="docs/ssh-mcp.en.md">AI setup</a> ·
  <a href="README.md">简体中文</a>
</p>

**StarSSH** puts an SFTP file manager and an SSH terminal side by side. Double-click a remote file to edit it in Monaco. Before saving, the editor checks whether the file has changed on the server.

- **Lightweight on the server.** Terminal sessions and SFTP use your existing SSH service. You don't need a persistent agent, a management panel, another open port or a StarSSH account. [See server measurements](docs/server-footprint.md#english-summary).
- **Share SSH connections with AI agents.** Connect Codex, Claude Code or Cursor over MCP. You can grant access to a saved connection without pasting SSH passwords, private keys or one-time codes into chat.

[![StarSSH in the Ocean theme with an SFTP file tree and an SSH terminal showing container health](docs/screenshots/workspace.png)](docs/screenshots/workspace.png)

*Screenshots use sample hosts, files and terminal output. The desktop interface is in Simplified Chinese.*

## What runs on the server?

| Task | Server requirements and changes |
| --- | --- |
| Use a terminal, transfer files or edit remote text | New connections leave helper transfer off. Use an existing SSH account. File operations require the SFTP subsystem. |
| Give an AI client access | The MCP server and SSH gateway run on your computer. The remote machine needs no AI service. Commands and file access use the SSH account's permissions. |
| Inspect processes or system information, manage Docker or use the website panel | Opt in per connection. StarSSH transfers a Linux helper over SFTP and invokes it over SSH. Each inspection command exits when it finishes. |
| Host websites, manage services or forward ports | Your actions can write configuration, start persistent services or open ports. Installing the dedicated Nginx instance is a separate step. |

In our **[v0.1.1 server benchmark](docs/server-footprint.md#english-summary)**, a shell and SFTP session created no StarSSH data directory on a Debian 12 container with one CPU core and 512 MiB of RAM. Enabling the helper left **7.49 MiB** of files. No helper process was present during idle sampling. The entire container averaged **0.013% of one core** while idle and **0.53%** while we requested the process list every 2.5 seconds. We measured each case for 60 seconds. Results depend on load and process count.

## How can AI agents use SSH?

StarSSH implements the [Model Context Protocol (MCP)](docs/ssh-mcp.en.md) over stdio. Your choice of AI client supplies the model. The desktop and AI can reuse an authenticated SSH connection while keeping their channels separate.

1. Save a test connection. In **配置中心 → AI / MCP → MCP 配置**, copy the local server configuration.
2. Follow the [MCP setup guide](docs/ssh-mcp.en.md) for your client. Under **连接 ID**, generate an ID for a single host.
3. In a trusted client, replace the placeholder with your ID and try a local status check. The first successful check starts the [local SSH gateway](docs/ssh-mcp.en.md#verify-the-connection).

> Only call StarSSH's `ssh_session_status` for `<connection ID>`. Tell me whether a connection is available for reuse. Do not open a new session or run remote commands.

To inspect a remote log, the client also needs access to a local command runner and tools such as `ssh`. An authorized client can run commands and read or write files as the SSH user. Start with a restricted account and review [group access and revocation](docs/ssh-mcp.en.md#access-and-revocation) before expanding access.

## Install

[Download the latest stable release](https://github.com/qiweiff/star-ssh/releases/latest) or [run from source](#run-from-source).

| Desktop | Release asset | Installation |
| --- | --- | --- |
| Windows x64 | `star-ssh_*_x64-setup.exe` | Run the installer. WebView2 is required. |
| Ubuntu amd64 | `star-ssh_*_amd64.deb` | Run `sudo apt install ./file.deb` with the downloaded filename. Your desktop needs Secret Service for credential storage. |

Download `SHA256SUMS` from the same release before installing. On Windows, compare `Get-FileHash .\file.exe -Algorithm SHA256` with the matching entry. On Ubuntu, put both files in the same directory and run `sha256sum --check --ignore-missing SHA256SUMS`. Check that your package is marked `OK`.

**In-app updates** are enabled by default after you install a stable build with the update verification key. At startup, StarSSH checks GitHub Releases and downloads any newer stable version. After signature verification, choose **安装并重启** (Install and restart) or **稍后** (Later). You can resume from **配置中心 → 关于** (Configuration center → About). Save your work and let transfers finish before restarting. Restarting disconnects SSH sessions. Ubuntu may prompt for authorization.

To disable automatic downloads, turn off **启动时自动检查并下载更新** in **偏好设置** (Preferences). Development builds without a verification key, previews and packages from manual workflow runs support manual version checks only.

## First connection

1. In the configuration center, open **连接管理** (Connections) and click **新建连接** (New connection). Enter the host, port and username. Choose password, private key or keyboard-interactive authentication.
2. Choose **仅连接** to connect once or **保存并连接** to save the profile and connect. Verify the host fingerprint through a trusted channel.
3. Use the terminal on the right, or double-click a text file on the left to edit it. The editor checks for remote changes before saving. Press `Ctrl+Shift+P` for the command palette.
4. Click the star at the top left to open another host. Use the **+** menus to add panels to each side of a workspace.

| Connection groups · Paper | Remote editor · Iris |
| --- | --- |
| [![Profiles grouped by purpose](docs/screenshots/connections.png)](docs/screenshots/connections.png) | [![Editing a remote Go file in Monaco](docs/screenshots/editor.png)](docs/screenshots/editor.png) |

## Features

- **SSH and SFTP** support multiple tabs and terminals, reconnection, workspace restore, one-time passwords, port forwarding and drag-and-drop transfers. The terminal asks before pasting multiline commands.
- **Remote development** includes a Monaco editor that keeps unsaved changes across disconnects, a script library and Tmux sessions.
- **Operations** include process monitoring, Docker logs, systemd and OpenRC services, Cron, hosts and environment variables.
- **Websites and certificates** include a dedicated Nginx installation, reverse proxies and upstream groups. Deployment workflows can [switch backends from the command line](docs/nginx-upstream-cli.md).

## Optional components and data

**Remote helper.** Enable **传输 star-ssh-helper** under **高级功能** and reconnect to use panels that require it. StarSSH installs the helper under `/var/lib/star-ssh/` on Linux amd64 or arm64. The SSH user needs permission to write and execute files there. Some operations require additional privileges. Disabling transfer leaves existing files and managed services in place. See the [installation and removal notes](SECURITY.md#远端-helper-和-nginx).

**Configuration sync.** [Host the sync service](backend/README.md), back up your local data and enter your own server address in **配置同步**. Register on the first device, then sign in on the others. End-to-end encrypted records include credentials, groups, scripts, recent connections and the CA library. Two-factor authentication is available.

**Local data.** StarSSH uses Windows DPAPI or an encryption key stored through Linux Secret Service to protect saved connections. Scripts and some UI state may be stored in plain text. This edition does not migrate older plain-text profiles, single-CA files or workspace layouts. Review the [security notes](SECURITY.md) before enabling sync or granting access.

## Run from source

Install Node.js 22.12+, stable Rust, Go 1.22+ and the [Tauri 2 platform prerequisites](https://v2.tauri.app/start/prerequisites/). From the repository root, run the following commands.

```sh
npm ci
npm run tauri dev
```

Development builds compile both helper architectures without Docker. Packaging uses Docker Buildx to build Nginx from source. The optional sync backend needs Go 1.26.1+. See the [development guide](CONTRIBUTING.md) and [release workflow](docs/releasing.md).

## Contribute

See the [contribution guide](CONTRIBUTING.md) and [CI results](https://github.com/qiweiff/star-ssh/actions/workflows/ci.yml). Open an [issue](https://github.com/qiweiff/star-ssh/issues) for bugs or suggestions. [Report security concerns privately](SECURITY.md#报告安全问题). Remove host details, keys, codes, connection IDs and personal information before sharing logs or screenshots.

StarSSH is licensed under the [Apache License 2.0](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) for bundled components.
