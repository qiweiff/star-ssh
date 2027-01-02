# Connect to your first server with StarSSH

[Home](../README_EN.md) · [简体中文](getting-started.md) · [Troubleshooting](#troubleshooting)

You’ll need a server or NAS you have permission to access over SSH. Have its address, SSH port, username and password or private key ready. Your provider’s dashboard usually lists the server address and sign-in instructions. For a work or school server, ask the administrator.

Install StarSSH on your computer. You can skip sync and AI setup. You don’t need a StarSSH account. The app is in Simplified Chinese, so the steps below include the labels you’ll see.

## 1. Install the desktop app

Open the [latest stable release](https://github.com/qiweiff/star-ssh/releases/latest) and choose the installer for your computer. For the desktop client, skip the sync server archives, `compose.yaml` and the source code. Check your download against `SHA256SUMS` from the same release before installing.

- **Windows x64** — Download the file ending in `_x64-setup.exe` and double-click it. WebView2 is required.
- **Ubuntu amd64** — Download the file ending in `_amd64.deb`. In the download folder, open a terminal and type `sudo apt install ./` followed immediately by the full filename. Press Enter. Your desktop needs a keyring that provides Secret Service.

<details>
<summary>How do I check my download?</summary>

Save the installer and `SHA256SUMS` in the same folder. The example uses v0.2.32. Substitute your downloaded filename if the version differs. The Windows installer has no Authenticode signature.

**Windows** — Open PowerShell in that folder and run the following command. Open `SHA256SUMS` in Notepad and compare the hash with the line for your installer. Letter case doesn’t matter.

```powershell
Get-FileHash .\star-ssh_0.2.32_x64-setup.exe -Algorithm SHA256
```

**Ubuntu** — Run the following command in the download folder. Check that your `.deb` filename appears with `OK`.

```sh
sha256sum --check --ignore-missing SHA256SUMS
```

If the check fails, stop and download the matching files from the release page again.

</details>

**Update interrupted?** StarSSH retries a stalled or disconnected download up to three times. Once you're back online, you can also select **关于 → 检查更新** (About → Check for updates). Even after reopening StarSSH, the download resumes from the last saved byte if the installer is unchanged and the server supports it. After verifying the signature, StarSSH asks you to confirm installation and restart.

## 2. Enter your server details

Open **连接管理** (Connections) and click **新建连接** (New connection) at the top right. Give it a **名称** (Name) you’ll recognize, such as “Test server”. You can leave **分组** (Group) and **备注** (Notes) empty.

- **IP / 主机名** (Host) — Enter your server’s IP address or hostname. Leave out `https://` and any page path.
- **端口** (Port) — Keep the default SSH port `22` unless you were given a different one.
- **账号** (Username) — Use the server login name. Your hosting account may have a different username and password.
- **认证方式** (Authentication) — Choose **密码** for the server password or **私钥 → 选择文件** for the private key file you kept when setting up the server. If the key has a passphrase, enter it in **私钥口令**. Choose **Keyboard Interactive** if your administrator asks you to use interactive prompts.

Replace the sample host `test.example.com` and username `demo` with your own. Leave **高级功能** (Advanced features) at its defaults. That section is collapsed in the screenshot.

<p align="center">
  <img src="screenshots/first-connection.png" width="420" alt="New connection form with test.example.com, port 22 and username demo. The first button saves and connects. The third connects once.">
</p>

- **Try it once.** Click **仅连接** (Connect only). This won’t add the profile to your saved connections.
- **Use it again.** Click **保存并连接** (Save and connect). If you selected a private key file, its contents are saved locally too. Use your own computer. [How StarSSH stores credentials](../SECURITY.md#本机数据)

When you manually connect to a host with no recorded fingerprint, compare **当前指纹** (Current fingerprint) with the **server’s SSH host fingerprint** from your provider or administrator. Your personal login key has its own separate fingerprint. Only click **信任此指纹并继续连接** (Trust and continue) if they match. If it differs or changes unexpectedly, cancel and find out why first.

On a new device, sign in to the same account and let sync finish. By default, StarSSH trusts the fingerprint presented during connection if it matches the synced record and there are no conflicts. For manual review, turn off **自动确认与同步记录一致的指纹** under **偏好设置 → 服务器指纹**.

In **连接管理**, click the status in the **服务器指纹** column to compare local and synced fingerprints. Verify the fingerprint with the server console or administrator, check the box and select **在本机信任**. Connections to the same host and port share that local decision. Select **需核对** to filter the list. **批量核对** is available for multiple eligible servers. Verify imported or conflicting keys individually when connecting.

Keep exported JSON files private. They can include plaintext passwords, private keys and one-time password seeds.

### Use one key on several servers

1. Connect with existing credentials. Open **StarSSH → 密钥库** (Key library) to generate a key pair. Set a passphrase to protect the private key. Keys previously generated in SSH management appear here too.
2. Click **授权到服务器** (Authorize on server). Check the account and fingerprint before confirming. StarSSH installs only the public key. Keep your session open and click **验证登录** (Verify login) to test a separate connection.
3. Under **系统 → SSH 管理 → 公钥授权**, open the key’s menu and choose **用于此连接** (Use for this connection). You can also choose **私钥 → 密钥库** when editing a connection. The library stays on this device. Saving a connection creates a private key copy that syncs with the connection if sync is enabled.

**仅远端** means the library has no matching private key. **未知** means StarSSH could not determine the authorization status. Deleting a local key leaves server access unchanged. To revoke access, open the target account’s SSH management page. StarSSH verifies an alternative login before removing the public key.

### Limit public key login by source IP

Open **系统 → SSH 管理 → 查看登录规则 → 设置公钥登录范围**. By default, StarSSH enables public key authentication for the current account without tying it to a network or proxy. Existing server restrictions still apply. Rules created by older versions stay in place until you edit them.

To limit all authorized keys for this account to specific networks, turn on **启用来源 IP 白名单**. Enter source IP addresses or CIDR ranges as seen by the server, one per line. Keep your current address in the list and add any backup exit addresses. StarSSH tests a new connection with the selected key and restores the previous configuration if verification fails.

## 3. Check the connection

Type `pwd` in the **终端** (Terminal) on the right and press Enter. On Linux, you’ll see your current directory, such as `/home/demo`. This just displays your location.

Paste that path into the address bar above **文件** (Files) on the left and press Enter. You’re now looking at the same directory on both sides. **此目录为空** just means it’s empty.

To try an upload, choose a test folder you can write to. Drag in a small `.txt` file with no private information and a name that isn’t already in use. Double-click it after the upload finishes. Pressing `Ctrl+S` writes any edits back to the server.

## Keep one connection in several groups

New connections start in **默认分组** (Default group). Under **分组** (Groups), select **Production** and **Web services**, then keep or deselect the default group. To create a group, type a name and press Enter. Each group has its own order. Editing the connection updates it everywhere.

**连接管理** (Connections) shows saved connections by group. Click **新建分组** to create a group or use the rename button on the right of a custom group’s header. Searching expands matching groups. Clearing the search restores your previous view.

- **Add to another group.** Clear any search and turn off the **需核对** filter first. Hold Ctrl and drag the handle beside a connection to another group. Dragging without Ctrl replaces only the group you dragged from.
- **Remove from a group.** Edit the connection and deselect that group. Every connection needs at least one group. Removing the last one returns the connection to **默认分组** (Default group). Deleting the connection removes it from every group.
- **Sync across devices.** Memberships and their positions sync with the connection. Update all devices first. Version v0.2.2 hides the default group when a connection also belongs to other groups. Versions up to v0.2.1 show only one group. Saving edits in older versions may discard hidden memberships.

JSON exports include all memberships. Check the group names before importing. Each [authorized MCP group ID](ssh-mcp.en.md#access-and-revocation) can access servers added to that group. You can also create an ID for the default group. Update all synced devices first.

## Enable or update the remote helper

For SSH terminals and SFTP alone, leave the helper off by default. To use the process manager or Docker panel, edit the connection, enable **高级功能 → 传输 star-ssh-helper** (Advanced features → Transfer star-ssh-helper), save and reconnect.

Starting with v0.2.32, StarSSH includes a Rust helper. With transfers enabled, StarSSH checks the version after login and installs or updates `/var/lib/star-ssh/star-ssh-helper` over SFTP when needed. The server must run Linux on amd64 or arm64. Your SSH account needs write and execute permissions on the installation directory. You don’t need to install Rust on the server or migrate existing data.

StarSSH runs the helper over SSH on demand. The process exits after a typical query. Managed programs and scheduled tasks can keep running after you disconnect. Turning transfers off and disconnecting leaves existing files and services in place. Install or update Nginx separately. [Installation and removal](../SECURITY.md#远端-helper-和-nginx)

## Troubleshooting

| What you see | What to check |
| --- | --- |
| The connection times out | Check the address and SSH port. Does your network require a company VPN to reach the server? |
| No fingerprint prompt on a new computer | By default, StarSSH skips the prompt for a fingerprint already trusted locally or matching a conflict-free synced record. If the connection fails, check **连接管理 → 服务器指纹** for conflicts. |
| Authentication fails | Check the server username and sign-in method. For key login, select the private key. The `.pub` file is the public key. |
| The terminal works but no files appear | Click **加载文件管理器** (Load file manager) if shown. Check that SFTP is available and that you can read the directory. |
| Another computer shows **当前 StarSSH 版本过低** (StarSSH is out of date) for the same server | The server uses a newer helper protocol. The older client disables helper features in that tab. The SSH terminal and file manager still work. Update StarSSH on that computer and reconnect. Leave the server’s helper in place. |
| You can open a file but can’t save it | Check write access to the file and its directory. Try a test file in your own folder first. |
| 远端文件已被修改 (The remote file has changed) | Cancel the save, copy your edits somewhere safe and review the newer server version before overwriting it. |

If you’re still stuck, [report the problem](https://github.com/qiweiff/star-ssh/issues) with your operating system, app version and error message. Remove addresses, usernames, credentials, authentication codes and connection IDs first.

## When you need more

- **Another host.** Click **StarSSH** at the top left, then select **连接管理** (Connections). Open another connection and your first terminal stays in its own tab.
- **Long-running tasks.** If your server has tmux, open **Tmux** from the **+** menu on the left. Create a session and start your task there so you can reattach later.
- **More tools.** Open **工作区** (Workspace) at the top left for port forwarding, managed programs, websites and certificates. For scheduled tasks, choose **系统 → Cron**.
- **Updates.** By default, the stable app checks once a day and downloads and verifies new releases in the background. Look for a dot on the StarSSH tab and a **新版本** (New version) badge next to **关于** (About). The app prompts you once per release. Choose **稍后** (Later) to keep working, then install from **关于** when ready. A restart disconnects SSH, so save edits and finish transfers first. **偏好设置 → 应用更新** (Preferences → App updates) has separate switches for daily checks and pop-ups. You can always check manually in **关于**.
- **Install or upgrade Nginx.** Open **证书/网站 → nginx** and choose **安装 Nginx** (Install) or **切换版本** (Switch version). Use the bundled build offline. For newer releases, select **Nginx 官方源** and pick a stable or mainline version. The desktop app downloads a package matching the server OS and architecture, then transfers it over SSH. If the server lacks a required library or your sites need extra modules, choose the bundled build or a published StarSSH standalone build. StarSSH checks the site configuration before switching. A running instance restarts with a brief interruption. A stopped one stays stopped.
- **Manage frp.** Connect as root to a Linux host running systemd. Enable **传输 star-ssh-helper** under **高级功能**, reconnect, then open **工作区 → 应用商店** (Workspace → App Store). Installing frp leaves both services stopped. In **管理** (Manage), select **服务端 frps** to view the port and token, or **客户端 frpc → 配置连接** to enter the server address, port and token and add a tunnel. Start the services you need. Stop both before switching versions or uninstalling. Uninstalling keeps the configuration and token.
- **Install Docker.** Open **工作区 → 应用商店 → Docker** (Workspace → App Store → Docker). If Docker is running, you can manage it directly. To install it on Debian or Ubuntu with systemd, connect as root, select a stable version and choose **安装并启动** (Install and start). This installs Engine, Compose and Buildx from Docker’s official APT repository. **更多设置** (More settings) lets you choose an empty data directory and add Docker Hub mirrors. To add a missing Compose plugin to an existing Docker CE installation from that repository, open **Docker → 编排** (Compose).
- **Use Redis, MySQL or PostgreSQL.** Install the database from the App Store with **仅本机** (server loopback). Under **管理 → 概览与连接** (Manage → Overview and connection), select **开启 SSH 隧道** (Open SSH tunnel). Use the displayed local address and port in your desktop database client. For MySQL or PostgreSQL, grant your application its own account or role and save the password when it appears. **备份与恢复** (Backup and restore) lets you download a copy, set a daily schedule or restore a backup. SQL restores create a new database. Redis restores replace all keys after taking a safety snapshot.
- **AI help.** Save a test host and follow the [AI setup guide](ssh-mcp.en.md) to share that connection with your assistant.
