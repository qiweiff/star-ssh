# Ask Codex, Claude Code or Cursor to investigate a server problem

[StarSSH home](../README_EN.md) · [简体中文](ssh-mcp.md) · [First connection](getting-started.en.md) · [Revoke access](#access-and-revocation)

StarSSH lets your AI assistant reuse an authenticated SSH connection through MCP. After setup, **ask in your usual AI client**. StarSSH handles sign-in and one-time passwords. You won’t need another service or an extra open port on the host.

Use a trusted client that supports local MCP tools. To read remote files, it also needs to run tools such as `ssh` on your computer. Start with a restricted test account. Consider which files and logs your AI provider might receive.

## Authorize a test host

1. Follow the [first connection guide](getting-started.en.md) and choose **保存并连接** (Save and connect). If you previously chose **仅连接** (Connect only), save the host first. Keep StarSSH open for any fingerprint or authentication prompts.
2. Click **StarSSH** at the top left. Go to **AI / MCP → 连接 ID → 生成 ID** (Generate ID). Select **单台服务器** (One server), pick your test host under **保存连接** and give it a recognizable **显示名称** (Label). Click **生成** (Generate).
3. Find the new entry and check for **本机可用** (Enabled on this device). You’ll use **复制 ID** (Copy ID) to [verify the connection](#verify-the-connection). Treat this ID as sensitive and share it only with a trusted client.

<p align="center">
  <img src="screenshots/ai-host.png" width="460" alt="The AI connection dialog with a single test server selected and a label for log analysis">
</p>

If there is no recorded fingerprint for the host and port, AI connections ask for confirmation by default. Under **偏好设置 → 服务器指纹**, you can enable **AI 连接无指纹记录的服务器时自动确认**. This trusts and saves the first fingerprint received, which could belong to an impersonator. Changed fingerprints still require confirmation. Connection ID permissions and one-time password requirements still apply.

## Create an ID for the default group

**Update all synced devices first.** Clients running v0.2.8 or earlier will stop syncing when they receive a default group ID. Upgrade those clients to resume syncing.

In **连接管理 → 分组管理** (Connections → Manage groups), right-click **默认分组** (Default group) and select **MCP 连接 ID → 生成 ID**. You can also go to **AI / MCP → 连接 ID → 生成 ID** and select **分组 → 默认分组**.

The AI can read the names and notes of group members and connect to them. New connections start in the default group. Removing the last group from a connection also returns it to the default group. To exclude a host, select another group first, then deselect **默认分组**.

## Use the same ID on another computer

Sign in to the same sync account. Under **AI / MCP → 连接 ID**, find the ID marked **本机未授权** (Not authorized on this device). Turn on **允许本机使用**, check the target and click **授权本机**. Group IDs follow group renames. Configure the local MCP launch path on each computer.

## Configure one client

Choose **AI / MCP → MCP 配置 → 复制配置** (Copy configuration). The configuration tells your client how to launch StarSSH’s local MCP server. The connection ID you just created grants access to a host.

**Pick just your client**　[Codex](#codex) · [Claude Code](#claude-code) · [Cursor](#cursor)

The examples use a fictional Ubuntu user named `alice`. Replace the executable (`command`) and the data directory (after `--data-dir`) with the actual paths you copied. Keep your other MCP servers. Leave SSH credentials and the connection ID out of these settings.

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

Reload your MCP configuration and check that `star-ssh` appears. Copy the test host’s ID from **连接 ID** in StarSSH.

**Before your first check**, note that a successful `ssh_session_status` call can start the SSH gateway on your computer. For WSL support, it listens on a random port on all local IPv4 interfaces. The client receives connection identifiers and a local key path even if you ask it to omit them from its reply.

Paste this prompt into your assistant, replacing the placeholder with the ID you just copied.

> Only call StarSSH's ssh_session_status with id set to `<my test host ID>`. Tell me whether the connection is ready for reuse. Do not open a session or print gateway details.

If there is no session to reuse, the server may still be online. Once the ID shows **本机可用**, try a remote task. The assistant can call `ssh_session_open` directly to open or reuse a session without checking status first.

Choose a log that contains no credentials or personal information. Replace the path below with the actual file path.

> Use the test host I authorized earlier. Show me your planned read-only command and wait for approval. Then inspect the last 30 lines of ~/demo/app.log and explain the most recent error. Do not edit files or restart services.

The second task requires a client that can run local commands. MCP handles sessions. System tools such as `ssh`, `scp` and `sftp` connect to the gateway. An independent channel does not inherit your terminal's current directory or scrollback, so provide a file path.

<details>
<summary>Troubleshooting details for MCP tools and the local gateway</summary>

Reload the MCP configuration. The `star-ssh` server exposes [three tools](../src-tauri/src/mcp_server.rs).

| Tool | Parameters | Behavior |
| --- | --- | --- |
| `ssh_session_status` | Host `id` or group `id` with `serverId` | Reads local session state and returns gateway information without probing the remote host. |
| `ssh_session_open` | Host `id` or group `id` with `serverId` | Opens or reuses an authenticated SSH connection and returns local gateway settings. |
| `ssh_group_list` | Group `id` | Lists current host names, notes and `serverId` values for choosing a target. |

- To list group members, call only `ssh_group_list`. Check `connected` for session status. The client may receive `gateway` even when disconnected.
- Use `gateway.user` and `gateway.port` exactly as returned. Pass `gateway.identityFile` to `-i` as one argument, quoting paths that contain spaces. Keep key contents out of chat.
- For `-F` commands in `gateway.examples`, first save `gateway.sshConfig` to a separate temporary file. For a Windows gateway accessed from WSL, use `gateway.sshConfigWsl` and follow `gateway.environmentNote` to choose the address. Avoid overwriting existing files and remove the temporary file when finished.

</details>

## Access and revocation

- Asking an agent to read only is a request. Enforce permissions with the SSH account on the server.
- A group grant includes hosts added later. Removing a connection from one group leaves access through its other authorized groups and individual IDs intact.
- Files, logs and metadata may reach the AI provider. Keep IDs, local configuration and sensitive output out of public chats, issues and repositories.
- Restrict gateway access to trusted local environments and protect the app data directory. See [security notes](../SECURITY.md#ai--mcp-授权).
- In **AI / MCP → 连接 ID**, turn off **允许本机使用** to block new access on this computer. Choose **从所有设备删除** to revoke it on other devices when they next sync. To end ongoing work, close the relevant client, disconnect active sessions and check remote jobs.
