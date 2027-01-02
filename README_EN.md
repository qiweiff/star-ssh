<p align="center">
  <img src="./public/star-ssh.svg" alt="StarSSH" width="128" />
</p>

<h1 align="center">StarSSH</h1>

<p align="center">
  An open-source SSH client for you and your AI assistant.
</p>

<p align="center">
  English | <a href="./README.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/qiweiff/star-ssh/releases"><img alt="Releases" src="https://img.shields.io/github/v/release/qiweiff/star-ssh?label=Release&amp;color=087db9" /></a>
  <a href="./LICENSE"><img alt="Apache 2.0" src="https://img.shields.io/badge/License-Apache_2.0-2465aa" /></a>
  <a href="./docs/ssh-mcp.en.md"><img alt="AI setup guide" src="https://img.shields.io/badge/AI-MCP-6955ae" /></a>
  <a href="#platforms"><img alt="Windows · Ubuntu" src="https://img.shields.io/badge/Platforms-Windows_%7C_Ubuntu-475569" /></a>
</p>

<p align="center">
  <a href="https://github.com/qiweiff/star-ssh/releases/latest"><img alt="Download StarSSH" src="./.github/assets/download-en.svg" /></a>
</p>

## Overview

StarSSH puts the SFTP file manager and SSH terminal side by side. Drag files in to upload, double-click a configuration file to edit it on the server, or right-click a folder to open a terminal there. Each server gets its own tab so you can switch hosts without losing your place.

StarSSH is free to use and requires no account. You can authorize Codex, Claude Code or Cursor to work on the same server alongside you. StarSSH opens or reuses an SSH connection in the background as needed, so you can leave the terminal closed.

For terminal and file access, all you need is the server’s existing SSH and SFTP services. There’s no extra port to open or persistent agent to install. Enable the optional Rust helper per connection to check resource usage, manage processes or work with Docker. It exits after each system query.

| Server footprint | Linux amd64 |
| --- | --- |
| Terminal and SFTP only | No helper upload required |
| Enable the helper | About 12 MiB per upload, updated when the version changes |
| Server overview | About 4.6 MiB peak memory and 8 ms per query |
| Process list | About 4.6 MiB peak memory, including a 300 ms CPU sampling interval |

These are median measurements of the Rust helper in a container limited to one CPU and 512 MiB of RAM. They exclude SSH round trips and the resources used by your applications. [Method and comparison with the previous helper](docs/server-footprint.md#english-summary)

## Features

| Feature | Capabilities |
| --- | --- |
| Interface language | Choose Simplified Chinese, English, Russian or Japanese under **StarSSH → Preferences → General → Language**. The default follows your system. Your choice stays on this device. |
| Connections | Find hosts by name, address or group. Sign in with a password, private key or keyboard-interactive authentication. |
| SSH terminal | Open multiple tabs and terminals, reconnect, forward ports and attach to tmux sessions. |
| SFTP | Drag files in to upload, download files, track transfers, change permissions and open a terminal in a directory. |
| Remote editing | Edit multiple files with syntax highlighting, find and replace, and checks for remote changes before saving. |
| AI assistants | Grant access to one server or a group. Managing StarSSH itself requires a [local MCP ID](docs/ssh-mcp.en.md#local-management) and desktop approval for each action. |
| Script library | Save frequent commands and send them to the active terminal. |
| Linux management | Monitor resources and processes, read Docker logs, and manage services, scheduled jobs and environment variables. |
| Websites | Manage Nginx sites, reverse proxies, load balancing and certificates. |
| Sync | Optionally sync saved connections, server fingerprints and server or group IDs. Approve access on each device. Local IDs stay on the computer that created them. [Self-host encrypted sync](backend/README_EN.md) with Docker Compose or a Linux binary for amd64 or arm64. Registration is open, so restrict access to trusted clients. |

Screenshots　[Connections](docs/screenshots/connections.png) · [Files and terminal](docs/screenshots/workspace.png) · [Remote editor](docs/screenshots/editor.png)

## Platforms

| Desktop | Requires | File |
| --- | --- | --- |
| Windows x64 | WebView2 | `.exe` |
| Ubuntu amd64 | A keyring with Secret Service | `.deb` |

[Download the stable release](https://github.com/qiweiff/star-ssh/releases/latest) and install it on your computer. By default, stable builds check for updates once a day, download and verify the installer in the background, then wait for your approval to install and restart.

Click **新建连接** (New connection), enter the server address, port and username, and choose a sign-in method. Select **仅连接** (Connect only) to try it once. Verify the server fingerprint before continuing. [Installation and first connection guide](docs/getting-started.en.md)

## AI assistants

Copy the local MCP configuration under **AI / MCP** and create an inspection ID for a test server. Ask your assistant about Docker, websites, certificates or cluster status. Grant specific actions as needed. Click the bell in the lower-right corner or open **AI / MCP → Activity log** to review, approve or reject a request.

You can enable [automatic approval](docs/ssh-mcp.en.md#automatically-approve-management-requests) under **Management permissions** for each server or group ID. It is off by default and applies only on this device. Requests that require a local resource, additional input or typed confirmation still need your review.

Try “Plan a loopback-only Redis deployment, forward it to port 16379 on my computer, and check connectivity after I approve.”

Keep StarSSH running. [Background port forwarding](docs/ssh-mcp.en.md#background-port-forwarding) works without an open terminal or raw SSH / SFTP access. Enabling raw SSH / SFTP separately gives the assistant direct command and file access as the login account.

[Codex](docs/ssh-mcp.en.md#codex) · [Claude Code](docs/ssh-mcp.en.md#claude-code) · [Cursor](docs/ssh-mcp.en.md#cursor) · [Access and revocation](docs/ssh-mcp.en.md#access-and-revocation)

## Server management

To use panels that need the helper, enable **传输 star-ssh-helper** under **高级功能** (Advanced features) for a connection and reconnect. The helper supports Linux amd64 and arm64. It exits after each system or process check.

**If several computers manage the same server, upgrade them all to v0.2.32 or later.** Once the server uses helper protocol 130, older clients disable helper-dependent features. Terminal and SFTP access still work.

The bundled Nginx binary ships with the desktop client and is uploaded separately when you install it. Disabling transfers leaves uploaded files in place. Websites, services and port forwards have their own resource costs. [Installation and removal](SECURITY.md#远端-helper-和-nginx)

## Contributing

[Report a bug, ask a question or suggest a feature](https://github.com/qiweiff/star-ssh/issues/new/choose) or [browse existing issues](https://github.com/qiweiff/star-ssh/issues). For running from source, building and testing, see the [contribution guide](CONTRIBUTING.md). [Report security issues privately](SECURITY.md#报告安全问题).

## License

StarSSH is licensed under the [Apache License 2.0](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) for bundled components.
