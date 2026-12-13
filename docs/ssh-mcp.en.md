# Use SSH with Codex, Claude Code or Cursor over MCP

[StarSSH home](../README_EN.md) · [简体中文](ssh-mcp.md) · [Server benchmarks](server-footprint.md)

StarSSH is an open-source SSH client with a local Model Context Protocol (MCP) server. Your AI client launches StarSSH over stdio and can reuse a connection you have already authenticated. The remote host only needs its existing SSH service for this connection. You do not need to deploy a remote MCP server, install the StarSSH helper or open another port on the host.

For example, when a service reports an error in your terminal, your agent can inspect the same machine's log over a separate SSH channel. StarSSH handles interactive one-time passwords. Keep credentials out of chat and treat connection IDs as sensitive.

## Authorize a test host

1. [Install StarSSH](https://github.com/qiweiff/star-ssh/releases/latest). Use **保存并连接** (Save and connect) with a restricted test account. Check the server fingerprint through a trusted channel. Keep the desktop app open for interactive authentication.
2. Go to **配置中心 → AI / MCP → MCP 配置 → 复制配置**. The copied `command` is the local executable. The `args` array contains `mcp`, `--data-dir` and the app data path.
3. Under **连接 ID → 生成 ID** (Generate ID), choose one saved host and give this grant a recognizable label. Share the ID only with a trusted client.

## Configure one client

The examples use a fictional Ubuntu user named `alice`. **Replace both paths with the values copied from StarSSH**, especially on Windows. Preserve other server entries. No SSH credentials or connection IDs belong in these settings.

### Codex

Add this entry to [Codex's configuration](https://developers.openai.com/codex/config-reference/) in `~/.codex/config.toml`. TOML literal strings with single quotes allow Windows paths with single backslashes.

```toml
[mcp_servers.star-ssh]
command = '/usr/bin/star-ssh'
args = ['mcp', '--data-dir', '/home/alice/.local/share/com.starssh.app']
```

### Claude Code

Register the stdio server from the project directory where you use [Claude Code](https://code.claude.com/docs/en/mcp). The executable and its arguments follow `--`.

```sh
claude mcp add --transport stdio star-ssh -- "/usr/bin/star-ssh" mcp --data-dir "/home/alice/.local/share/com.starssh.app"
```

### Cursor

Merge the `star-ssh` entry into `mcpServers` in [Cursor's MCP settings](https://cursor.com/docs/context/mcp) at `~/.cursor/mcp.json`. Remove the two leading `//` notes from the copied snippet before using a strict JSON parser.

```json
{
  "mcpServers": {
    "star-ssh": {
      "command": "/usr/bin/star-ssh",
      "args": ["mcp", "--data-dir", "/home/alice/.local/share/com.starssh.app"]
    }
  }
}
```

**Windows and WSL**　On native Windows, use both Windows paths as generated. If your client launches the Windows executable from WSL, convert only `command` to a mount path such as `/mnt/c/.../star-ssh.exe`. Keep the Windows path after `--data-dir`. Read `gateway.environmentNote` before choosing the gateway address. Loopback in WSL may point to a different host.

## Verify the connection

Reload the MCP configuration. The `star-ssh` server exposes [three tools](../src-tauri/src/mcp_server.rs).

| Tool | Parameters | Behavior |
| --- | --- | --- |
| `ssh_session_status` | Host `id` or group `id` with `serverId` | Reads local session state and returns gateway information without probing the remote host. |
| `ssh_session_open` | Host `id` or group `id` with `serverId` | Opens or reuses an authenticated SSH connection and returns local gateway settings. |
| `ssh_group_list` | Group `id` | Lists current host names, notes and `serverId` values for choosing a target. |

**Before your first check**, note that a successful `ssh_session_status` call can start the SSH gateway on your computer. For WSL support, it listens on a random port on all local IPv4 interfaces. The client receives connection identifiers and a local key path even if you ask it to omit them from its reply.

Replace the placeholder with a single-host connection ID for this first prompt.

> Only call StarSSH's ssh_session_status with id set to `<my test host ID>`. Tell me whether the connection is ready for reuse. Do not open a session or print gateway details.

For a remote task, choose a test log that contains no credentials or personal information.

> Use the test host I authorized earlier. Show me your planned read-only command and wait for approval. Then inspect the last 30 lines of ~/demo/app.log and explain the most recent error. Do not edit files or restart services.

The second task requires a client that can run local commands. MCP handles sessions. System tools such as `ssh`, `scp` and `sftp` connect to the gateway. An independent channel does not inherit your terminal's current directory or scrollback, so provide a file path.

Follow `gateway.sshConfig` for the address, port and `gateway.user`. Reference the local key by its path in `gateway.identityFile`. In WSL, consult `gateway.sshConfigWsl` and `gateway.identityFileWsl` when available. Keep key contents out of chat.

## Access and revocation

- Asking an agent to read only is a request. Enforce permissions with the SSH account on the server.
- A group grant includes hosts added later. Files, logs and metadata may reach the AI provider. Keep IDs, local configuration and sensitive output out of public chats, issues and repositories.
- Restrict gateway access to trusted local environments and protect the app data directory. See [security notes](../SECURITY.md#ai--mcp-授权).
- In **AI / MCP → 连接 ID**, turn off **允许使用** or delete the ID to block new access. To end ongoing work, close the relevant client, disconnect active sessions and check remote jobs.
