<p align="center">
  <img src="public/star-ssh.svg" width="88" alt="">
</p>

<h1 align="center">StarSSH</h1>

<p align="center">Run SSH terminals, edit remote files and manage Linux services in one desktop workspace.</p>

<p align="center">
  <a href="https://github.com/qiweiff/star-ssh/actions/workflows/ci.yml"><img src="https://github.com/qiweiff/star-ssh/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
</p>

<p align="center">
  <a href="https://github.com/qiweiff/star-ssh/releases">Downloads</a> ·
  <a href="#first-connection">First connection</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="README.md">简体中文</a>
</p>

[![SSH workspace in the Ocean theme with a remote file tree and a terminal showing container health](docs/screenshots/workspace.png)](docs/screenshots/workspace.png)

*Browse files over SFTP while checking service health in the terminal. The screenshots show the StarSSH frontend with sample hosts, files and terminal output. The interface is in Chinese.*

## Install

Check [GitHub Releases](https://github.com/qiweiff/star-ssh/releases) for installers. If there are no packages yet, [run from source](#run-from-source). SSH and SFTP work without a sync account or a remote helper.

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
- **AI and MCP** access can be granted per host or group. An authorized client can run commands and read and write files as the SSH user. Adding a server to an authorized group extends that access.

## Optional components and data

**Remote helper.** New profiles leave helper transfer off. Enable **传输 star-ssh-helper** under **高级功能** and reconnect to use panels that require it. StarSSH installs the helper under `/var/lib/star-ssh/` on Linux amd64 or arm64. The SSH user needs permission to write and execute files there. Some operations require additional privileges. Nginx installation is a separate action. See the [installation and removal notes](SECURITY.md#远端-helper-和-nginx).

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

Open an [issue](https://github.com/qiweiff/star-ssh/issues) for bugs or suggestions. [Report security concerns privately](SECURITY.md#报告安全问题). Remove host details, keys, codes, connection IDs and personal information before sharing logs or screenshots.

StarSSH is licensed under the [Apache License 2.0](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) for bundled components.
