# Ask Codex, Claude Code or Cursor to investigate a server problem

[StarSSH home](../README_EN.md) · [简体中文](ssh-mcp.md) · [First connection](getting-started.en.md) · [Revoke access](#access-and-revocation)

Your AI assistant uses MCP to access the servers you authorize. StarSSH opens or reuses SSH connections in the background, so you don’t need to open a terminal first. After setup, **ask in your usual AI client**. StarSSH handles sign-in and one-time passwords. You won’t need another service or an extra open port on the host.

Use a trusted client that supports local MCP tools. Raw gateway access also requires local tools such as `ssh`. Start with a restricted test account. Consider which files and logs your AI provider might receive.

This guide uses English labels. Under **StarSSH → Preferences → General → Language**, keep **System default** to follow your computer’s language or select **简体中文**, **English**, **Русский** or **日本語**. Changes take effect immediately on this device. The setting doesn’t sync or affect terminal input or output.

To manage only StarSSH on this computer, [generate a local MCP ID](#local-management) and [configure your client](#configure-one-client). You can skip the server setup.

## Authorize a test host

1. Follow the [first connection guide](getting-started.en.md) and choose **Save and connect**. If you previously chose **Connect only**, save the host first. Keep StarSSH open for any fingerprint or authentication prompts.
2. Click **StarSSH** at the top left. Go to **AI / MCP → Connection ID → Generate ID**. Select **Single server**, pick your test host in the **Save connection** dropdown and enter a recognizable **Display name**. Click **Generate**.
3. Find the new entry and check for **Available locally**. You’ll use **Copy ID** to [verify the connection](#verify-the-connection). Treat this ID as sensitive and share it only with a trusted client.

For a saved connection, right-click its SSH tab at the top of the window and choose **Open MCP** to view and manage its IDs. Opening the dialog does not generate an ID or change permissions.

<p align="center">
  <img src="screenshots/ai-host.png" width="460" alt="The AI connection dialog with a single test server selected and a label for log analysis">
</p>

If there is no recorded fingerprint for the host and port, AI connections ask for confirmation by default. Under **Preferences → Server fingerprint**, you can enable **Automatically trust fingerprints on the first AI connection**. This trusts and saves the first fingerprint received, which could belong to an impersonator. Changed fingerprints still require confirmation. Connection ID permissions and one-time password requirements still apply.

## Create an ID for the default group

**Update all synced devices first.** Clients running v0.2.8 or earlier will stop syncing when they receive a default group ID. Upgrade those clients to resume syncing.

In **Connections**, click **MCP** on the right of the **Default group** header, then click **Generate ID**. You can also right-click the group header and select **MCP connection ID**, or go to **AI / MCP → Connection ID → Generate ID** and select **Group → Default group**.

The AI can read the names and notes of group members and connect to them. New connections start in the default group. Removing the last group from a connection also returns it to the default group. To exclude a host, select another group first, then deselect **Default group**.

## Use the same connection ID on another computer

Sign in to the same sync account. Under **AI / MCP → Connection ID**, find the ID marked **Unauthorized on this device**. Turn on **Allow on this device**, check the target and click **Authorize this device**. Group IDs follow group renames. Configure the local MCP launch path on each computer.

## Local management

Each profile on this device can have one local MCP ID. StarSSH starts with none. A local ID cannot connect to a host, use `ssh_group_list` or open the SSH / SFTP gateway. **The ID and its permissions stay on this device.** For server tasks, a connection ID is enough.

1. Open **AI / MCP → Local management**. Choose what the assistant can request for connections and groups, SSH keys, scripts, local CAs, sync, preferences or the desktop client. To try it, select only **Client management**.
2. Click **Generate and enable ID** and copy the ID starting with `starssh-local-`. Use the same MCP configuration described below. Share the ID only with a trusted client.
3. Ask the assistant to check the app version using this ID. Review the target and action under **AI / MCP → Activity log**. **Each operation requires desktop approval, including version checks.**

> Use my local ID to request desktop.version. Report the installed StarSSH version without checking for updates.

After changing the scopes, click **Save permissions**. Turn off **Enable ID** to pause access and keep the permissions. Deleting and regenerating creates a new ID. A change to the grant requires a new plan for pending actions. Disabling or deleting a local ID leaves saved connections and server IDs in place. The connections and groups scope covers all saved hosts in the current profile. Changing membership can change which hosts an existing group ID can access.

**When do I use a connection ID?** Use a local ID to manage the script library. Use a server or group ID to run a script on a host, transfer files, install a public key, check or install CA trust, or issue a certificate using a local CA. You choose the local script, file, key or CA in the **Activity log** at approval time. A connection ID cannot browse the local libraries or select a resource by its local ID.

For example, ask the assistant to request `script.run` using the test host’s connection ID. Choose a script on the desktop and check its contents and the target account before approving. For password-based connections, choose a local key to verify key access, enable public-key login or change the password policy. Connections with a saved private key can reuse it by leaving the field blank. Revoking a key also supports password verification.

## Configure one client

Choose **AI / MCP → MCP configuration → Copy configuration**. The configuration tells your client how to launch StarSSH’s local MCP server. Connection IDs and local IDs share this configuration.

**Pick just your client**　[Codex](#codex) · [Claude Code](#claude-code) · [Cursor](#cursor)

The examples use a fictional Ubuntu user named `alice`. Replace the executable (`command`) and the data directory (after `--data-dir`) with the actual paths you copied. Keep your other MCP servers. Keep SSH credentials and all access IDs out of these settings.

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

Reload your MCP configuration and check that `star-ssh` appears. To test host access, copy the test host’s ID from **Connection ID** in StarSSH. To test local access only, use the `desktop.version` example above.

### Reduce repeated questions during a task

Under **StarSSH → Preferences → AI / MCP**, you can enable either or both options. Both are off by default and apply only on this device. After changing either setting, reconnect to StarSSH MCP in your AI client.

- **Reduce repeated confirmations for the same task** lets the AI continue routine steps within the scope you authorized. For example, it can check status and read log summaries while troubleshooting a server. It should still ask first if the target is unclear, the scope changes or it needs to take a new high-risk action such as restarting a service or deleting data. With only this option on, the AI still needs your explicit request to use raw SSH / SFTP.
- **Use SSH / SFTP when no matching tool is available** applies when you have authorized the task, target and scope and separately enabled **Raw SSH / SFTP** under **Management permissions** for that connection ID. The AI should check `starssh_actions` first and review the full list if a keyword search returns no matches. Only if StarSSH has no corresponding action may it use the raw gateway for that step without asking separately about SSH / SFTP. It should continue to prefer management tools for the other steps.

The AI must not switch to SSH / SFTP if an existing action lacks authorization, was denied, requires approval, failed or has an unknown outcome. **Both options only change the MCP prompt.** Whether the AI follows it depends on the model and client. Connection permissions, StarSSH approvals and the client's own confirmation requirements stay in effect.

### Start with inspection

New server and group IDs default to **Read-only monitoring**. Under **Management permissions**, you can choose **Routine operations**, **Full management** or **Custom** for individual actions. Enable synced IDs on each new device and review the management policy and raw SSH access separately.

**Upgrading an existing ID**　The upgrade does not grant local management or generate a local ID. If **Allow requests to use local resources** was off for a full or custom grant, review and save the server or group permissions again before requesting previously restricted actions such as file transfers or public key installation. Existing raw SSH access stays unchanged.

> Look up supported operations with starssh_actions. Use my test host ID to query helper.status. Tell me whether the helper is ready. Do not install anything.

Discovery is local. The helper check connects to the target. For operations that require the helper, enable **Advanced → Upload star-ssh-helper** in the saved connection and request a separate `helper.prepare` plan if needed.

### Automatically approve management requests

Under **AI / MCP → Connection ID**, open **Management permissions** for a server or group. Select **Full management** or **Custom**, turn on **Auto-approve management requests** and click **Save on this device**. **This switch is off by default and applies only to this ID on this device.** Start with **Custom** and grant only the actions you need. A group ID also covers servers added later.

StarSSH rechecks the target and permissions before it automatically approves an eligible request. The activity log records the decision. Authorized commands and file writes may run without another prompt. This switch grants no extra access. Raw SSH / SFTP and your AI client's confirmation settings stay separate.

- A local MCP ID still requires your approval for every action.
- You still review requests that require you to select a local resource, fill in local fields or type a confirmation. For example, you must enter the path to delete a file or the process ID to send a signal.
- To add a cluster member (`cluster.add`) without a prompt, enable automatic approval on both IDs, one for the primary and one for the new member.

### Review pending requests

StarSSH shows a prompt in the lower-right corner when a request needs review. System notifications omit targets, commands and arguments. If you miss a notification, click the bell in the lower-right corner or open **AI / MCP → Activity log**.

Check the target, action and arguments before approving or rejecting the request. If it needs more information, open the review dialog and enter or select it in StarSSH. Keep credentials out of the AI chat.

### Review a change

For this Redis example, have Docker and Compose running on the test host. Keep the StarSSH desktop app running. Under **Management permissions → Custom**, grant `compose.redisConnect` and its dependencies. You can leave **Raw SSH / SFTP** off.

> Look up the signed catalog revision and Redis status. Plan a local-only Redis deployment on port 6379 and forward it to 127.0.0.1 on port 16379 on my computer. Use compose.redisConnect, wait for approval, then verify the tunnel.

With the default approval settings, review the target and arguments under **AI / MCP → Activity log**. The workflow reuses a matching healthy deployment. It preserves installed data if forwarding fails. Check `forward.list` before retrying. The PING check accepts a response requiring authentication and never sends a password. Docker installation and changes to existing bindings require separate plans.

| Tool | Purpose |
| --- | --- |
| `starssh_actions` | Use `search` to discover actions, arguments and prerequisites. |
| `starssh_query` | Supply `id`, `action`, `args`, and a group member’s `serverId` when applicable. Lists support `offset` and `limit`. |
| `starssh_plan` | Preview a change and obtain a ten-minute `planId`. Automatically approved plans return `requiresApproval=false` and still require `starssh_apply`. |
| `starssh_apply` | Pass the original target and the plan ID as `taskId`. Repeating the same request returns the same task. |
| `starssh_task_status` | Check progress. Inspect actual state before retrying a partial or unknown outcome. Finish handed-off requests in the desktop app. |
| `starssh_task_cancel` | Cancel a pending request or ask a supported running step to stop. Earlier changes remain in place. |

After applying a plan, call `starssh_task_status` with the same target and `taskId`.

- `running` means the task is in progress.
- `queued` means the task is waiting for the desktop app to run it. If StarSSH is busy, it will retry. Keep the app running and check status without submitting another plan.
- Only `waiting` means the task is waiting for your approval.

Routine access covers approved program lifecycle actions. Certificate distribution, shell commands and other sensitive changes require desktop review by default. Review scripts, scheduled jobs, file writes and container privileges as carefully as shell access. Log tools return summaries. Request text excerpts separately. Arguments are limited to 96 KiB. Use transfers for larger files. Manual DNS returns TXT records and an `orderId` to pass back with the original parameters.

When `starssh_actions` returns `target: server`, use a connection ID. If `desktopSelection` is present, the user chooses the resource on the desktop during approval. Its `kind` identifies the resource and `required` indicates whether the user must make a selection. Omit local resource IDs from the request.

For `target: local`, check `localScope`, supply the [local ID](#local-management) without `serverId` and use `starssh_plan` and `starssh_apply` to request approval.

Enter secrets only in StarSSH. Keep the desktop running for store operations, cluster signing, forwards and approvals. Pairing a new cluster member requires grants for both targets. See [module coverage](mcp-coverage.md).

### Background port forwarding

StarSSH runs forwards started by `forward.*` or `compose.redisConnect` in the background. Before approving a new forward or enabling a saved rule, check the listening address, destination and direction under **AI / MCP → Activity log**. For custom permissions, select `forward.list` along with the forwarding actions you need. Closing a server tab or ending the AI conversation leaves these forwards running.

- **Check or stop a forward.** Ask the assistant to use the original connection ID to find the rule with `forward.list` and request approval for `forward.disable`. In the server’s **Port forwarding** panel, look for the **MCP background** tag. Click **Disable** to keep the rule or **Delete** to remove it.
- **Resolve a conflict.** The assistant cannot take over a running forward owned by a desktop terminal or a different grant. Check who’s using the port before stopping anything.
- **After a disconnect or restart.** Background forwards stop when the SSH connection drops, the grant becomes invalid or you quit StarSSH. Saved rules stay disabled when you reopen StarSSH. Ask the assistant to request approval for `forward.enable` when you need one again.

### Optional raw SSH and SFTP

The session tools below require **Raw SSH / SFTP**. It permits direct commands and file access as the remote account and is independent of management approvals.

**Before your first check**, note that a successful `ssh_session_status` call can start the SSH gateway on your computer. For WSL support, it listens on a random port on all local IPv4 interfaces. The client receives connection identifiers and a local key path even if you ask it to omit them from its reply.

Paste this prompt into your assistant, replacing the placeholder with the ID you just copied.

> Only call StarSSH's ssh_session_status with id set to `<my test host ID>`. Tell me whether the connection is ready for reuse. Do not open a session or print gateway details.

If there is no session to reuse, the server may still be online. Once the ID shows **Available locally**, try a remote task. The assistant can call `ssh_session_open` directly to open or reuse a session without checking status first.

Choose a log that contains no credentials or personal information. Replace the path below with the actual file path.

> Use raw SSH to access the test host I authorized earlier. Show me your planned read-only command and wait for approval. Then inspect the last 30 lines of ~/demo/app.log and explain the most recent error. Do not edit files or restart services.

The second task requires a client that can run local commands. MCP handles sessions. System tools such as `ssh`, `scp` and `sftp` connect to the gateway. An independent channel does not inherit your terminal's current directory or scrollback, so provide a file path.

<details>
<summary>Troubleshooting details for MCP tools and the local gateway</summary>

Reload the MCP configuration. The `star-ssh` server exposes the six management tools above and [three connection tools](../src-tauri/src/mcp_server.rs).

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

- **Read-only monitoring** limits management calls through this ID. If the client can use raw SSH, another grant or local credentials, also enforce permissions on the server.
- A group grant includes hosts added later. Removing a connection from one group leaves access through its other authorized groups and individual IDs intact.
- Files, logs and metadata may reach the AI provider. Keep IDs, local configuration and sensitive output out of public chats, issues and repositories.
- Restrict gateway access to trusted local environments and protect the app data directory. See [security notes](../SECURITY.md#ai--mcp-授权).
- In **AI / MCP → Connection ID**, turn off **Allow on this device** to block new access and stop background forwards for that ID on this computer. Choose **Delete ID from all devices** and confirm with **Delete from all devices** to revoke it on other devices when they next sync. To end ongoing work, close the relevant client, disconnect active sessions and check remote jobs.
