# Connect to your first server with StarSSH

[Home](../README_EN.md) · [简体中文](getting-started.md) · [Troubleshooting](#troubleshooting)

You’ll need a server or NAS you have permission to access over SSH. Have its address, SSH port, username and password or private key ready. Your provider’s dashboard usually lists the server address and sign-in instructions. For a work or school server, ask the administrator.

Install StarSSH on your computer. You can skip sync and AI setup. You don’t need a StarSSH account.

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

**Preferences.** Click **StarSSH** at the top left and choose **Preferences** in the sidebar. Switch categories at the top of the page on the right. Press Ctrl+F to search, change switches directly in the results and press Esc to clear the search. Your SSH sessions stay open as you navigate.

**Choose your language.** Open **General → Language**. The initial setting, **System default**, follows your computer’s language. You can also choose **简体中文**, **English**, **Русский** or **日本語**. The change takes effect immediately on this device. It doesn’t sync to other devices or change terminal input or output. This guide uses the English labels.

**Update interrupted?** StarSSH retries a stalled or disconnected download up to three times. Once you're back online, you can also select **About → Check for updates**. Even after reopening StarSSH, the download resumes from the last saved byte if the installer is unchanged and the server supports it. After verifying the signature, StarSSH asks you to confirm installation and restart.

## 2. Enter your server details

Open **Connections** and click **New connection** at the top right. Give it a **Name** you’ll recognize, such as “Test server”. You can leave **Group** and **Notes** at their defaults.

- **IP / hostname** — Enter your server’s IP address or hostname. Leave out `https://` and any page path.
- **Port** — Keep the default SSH port `22` unless you were given a different one.
- **Account** — Use the server login name. Your hosting account may have a different username and password.
- **Authentication method** — Choose **Password** for the server password or **Private key → Choose file** for the private key file you kept when setting up the server. If the key has a passphrase, enter it in **Private key passphrase**. Choose **Keyboard Interactive** if your administrator asks you to use interactive prompts.

Replace the sample host `test.example.com` and username `demo` with your own. Leave **Advanced** at its defaults. That section is collapsed in the screenshot.

<p align="center">
  <img src="screenshots/first-connection.png" width="420" alt="New connection form with test.example.com, port 22 and username demo. The first button saves and connects. The third connects once.">
</p>

- **Try it once.** Click **Connect only**. This won’t add the profile to your saved connections.
- **Use it again.** Click **Save and connect**. If you selected a private key file, its contents are saved locally too. Use your own computer. [How StarSSH stores credentials](../SECURITY.md#本机数据)

When you manually connect to a host with no recorded fingerprint, compare **Current fingerprint** with the **server’s SSH host fingerprint** from your provider or administrator. Your personal login key has its own separate fingerprint. Only click **Trust this fingerprint and connect** if they match. If it differs or changes unexpectedly, click **Reject** and find out why first.

If you use sync, sign in to the same account on a new device and let sync finish. By default, StarSSH trusts the fingerprint presented during connection if it matches the synced record and there are no conflicts. For manual review, turn off **Automatically trust matching synced fingerprints** under **Preferences → Server fingerprint**.

In **Connections**, click the status in the **Server fingerprint** column to compare local and synced fingerprints. Verify the fingerprint with the server console or administrator, check the box and select **Trust on this device**. Connections to the same host and port share that local decision. Select **To review** to filter the list. **Verify in bulk** is available for multiple eligible servers. Verify imported or conflicting keys individually when connecting.

Keep exported JSON files private. They can include plaintext passwords, private keys and one-time password seeds.

### Use one key on several servers

1. Connect with existing credentials. Open **StarSSH → Key library** and select **Generate key pair**. Set a passphrase to protect the private key. Keys previously generated in SSH management appear here too.
2. Click **Authorize on server**. Check the account and fingerprint before confirming. StarSSH installs only the public key. Keep your session open and click **Verify login** to test a separate connection.
3. Under **System → SSH management → Authorized public keys**, open the key’s menu and choose **Use for this connection**. You can also choose **Private key → Key library** when editing a connection. The library stays on this device. Saving a connection creates a private key copy that syncs with the connection if sync is enabled.

**Remote only** means the library has no matching private key. **Unknown** means StarSSH could not determine the authorization status. Deleting a local key leaves server access unchanged. To revoke access, open the target account’s **SSH management** page and choose **Revoke access** for the key. StarSSH verifies an alternative login before removing the public key.

### Limit public key login by source IP

Open **System → SSH management → View login rules → Set public key login scope**. By default, StarSSH enables public key authentication for the current account without tying it to a network or proxy. Existing server restrictions still apply. Rules created by older versions stay in place until you edit them.

To limit all authorized keys for this account to specific networks, turn on **Enable source IP allowlist**. Enter source IP addresses or CIDR ranges as seen by the server, one per line. Keep your current address in the list and add any backup exit addresses. StarSSH tests a new connection with the selected key and restores the previous configuration if verification fails.

## 3. Check the connection

Type `pwd` in the **Terminal** on the right and press Enter. On Linux, you’ll see your current directory, such as `/home/demo`. This just displays your location.

Paste that path into the address bar above **Files** on the left and press Enter. You’re now looking at the same directory on both sides. **This directory is empty** means there are no files to display.

To try an upload, choose a test folder you can write to. Drag in a small `.txt` file with no private information and a name that isn’t already in use. Double-click it after the upload finishes. Pressing `Ctrl+S` writes any edits back to the server.

## Keep one connection in several groups

New connections start in **Default group**. Under **Group**, select groups such as **Production** and **Web services**, then keep or deselect the default group. To create a group, type a name and press Enter. Each group has its own order. Editing the connection updates it everywhere.

**Connections** shows saved connections by group. Click **New group** to create a group or use the rename button on the right of a custom group’s header. Searching expands matching groups. Clearing the search restores your previous view.

- **Add to another group.** Clear any search and turn off the **To review** filter first. Hold Ctrl and drag the handle beside a connection to another group. Dragging without Ctrl replaces only the group you dragged from.
- **Remove from a group.** Edit the connection and deselect that group. Every connection needs at least one group. Removing the last one returns the connection to **Default group**. Deleting the connection removes it from every group.
- **Sync across devices.** Memberships and their positions sync with the connection. Update all devices first. Version v0.2.2 hides the default group when a connection also belongs to other groups. Versions up to v0.2.1 show only one group. Saving edits in older versions may discard hidden memberships.

JSON exports include all memberships. Check the group names before importing. Each [authorized MCP group ID](ssh-mcp.en.md#access-and-revocation) can access servers added to that group. You can also create an ID for the default group. Update all synced devices first.

## Enable or update the remote helper

For SSH terminals and SFTP alone, leave the helper off by default. To use the process manager or Docker panel, edit the connection, enable **Advanced → Upload star-ssh-helper**, save and reconnect.

Starting with v0.2.32, StarSSH includes a Rust helper. With transfers enabled, StarSSH checks the version after login and installs or updates `/var/lib/star-ssh/star-ssh-helper` over SFTP when needed. The server must run Linux on amd64 or arm64. Your SSH account needs write and execute permissions on the installation directory. You don’t need to install Rust on the server or migrate existing data.

StarSSH runs the helper over SSH on demand. The process exits after a typical query. Managed programs and scheduled tasks can keep running after you disconnect. Turning transfers off and disconnecting leaves existing files and services in place. Install or update Nginx separately. [Installation and removal](../SECURITY.md#远端-helper-和-nginx)

## Troubleshooting

| What you see | What to check |
| --- | --- |
| The connection times out | Check the address and SSH port. Does your network require a company VPN to reach the server? |
| No fingerprint prompt on a new computer | By default, StarSSH skips the prompt for a fingerprint already trusted locally or matching a conflict-free synced record. If the connection fails, check **Connections → Server fingerprint** for conflicts. |
| Authentication fails | Check the server username and sign-in method. For key login, select the private key. The `.pub` file is the public key. |
| The terminal works but no files appear | Click **Load file manager** if shown. Check that SFTP is available and that you can read the directory. |
| Another computer shows **StarSSH update required** for the same server | The server uses a newer helper protocol. The older client disables helper features in that tab. The SSH terminal and file manager still work. Update StarSSH on that computer and reconnect. Leave the server’s helper in place. |
| You can open a file but can’t save it | Check write access to the file and its directory. Try a test file in your own folder first. |
| **Remote file changed** | Cancel the save, copy your edits somewhere safe and review the newer server version before overwriting it. |

If you’re still stuck, [report the problem](https://github.com/qiweiff/star-ssh/issues) with your operating system, app version and error message. Remove addresses, usernames, credentials, authentication codes and connection IDs first.

## When you need more

- **Another host.** Click **StarSSH** at the top left, then select **Connections**. Open another connection and your first terminal stays in its own tab.
- **Default menu.** Under **StarSSH → Preferences → Workspace menu**, toggle items and drag to reorder them. Changes apply immediately to servers without a custom menu. App shortcuts appear only on servers where those apps are installed and manageable.
- **Long-running tasks.** If your server has tmux, open **Tmux** from the **+** menu on the left. Create a session and start your task there so you can reattach later.
- **More tools.** Open **Workspace** at the top left for port forwarding, managed programs, websites and certificates. For scheduled tasks, choose **System → Cron**.
- **Updates.** By default, the stable app checks once a day and downloads and verifies new releases in the background. Look for a dot on the StarSSH tab and a **New version** badge next to **About**. The app prompts you once per release. Choose **Later** to keep working, then install from **About** when ready. A restart disconnects SSH, so save edits and finish transfers first. **Preferences → General → App updates** has separate switches for daily checks and pop-ups. You can always check manually in **About**.
- **Install or upgrade Nginx.** Open **Certificates / sites → nginx** and choose **Install Nginx** or **Switch version**. Use the bundled build offline. For newer releases, select **Official Nginx repository** and choose **Stable** or **Mainline**. The desktop app downloads a package matching the server OS and architecture, then transfers it over SSH. If the server lacks a required library or your sites need extra modules, choose the bundled build or a published StarSSH standalone build. StarSSH checks the site configuration before switching. A running instance restarts with a brief interruption. A stopped one stays stopped.
- **Manage frp.** Connect as root to a Linux host running systemd. Enable **Upload star-ssh-helper** under **Advanced**, reconnect, then open **Workspace → App store**. Installing frp leaves both services stopped. In **Manage**, select **Server (frps)** to view the port and token, or **Client (frpc) → Configure connection** to enter the server address, port and token and add a tunnel. Start the services you need. Stop both before switching versions or uninstalling. Uninstalling keeps the configuration and token.
- **Install Docker.** Open **Workspace → App store → Docker**. If Docker is running, you can manage it directly. To install it on Debian or Ubuntu with systemd, connect as root, select a stable version and choose **Install and start**. This installs Engine, Compose and Buildx from Docker’s official APT repository. **More settings** lets you choose an empty data directory and add Docker Hub mirrors. To add a missing Compose plugin to an existing Docker CE installation from that repository, open **Docker → Compose**.
- **Use Redis, MySQL or PostgreSQL.** Install the database from the **App store** with **Local only** (server loopback). Under **Manage → Overview and connections**, select **Open SSH tunnel**. Use the displayed local address and port in your desktop database client. For MySQL or PostgreSQL, grant your application its own account or role and save the password when it appears. **Backup and restore** lets you download a copy, set a daily schedule or restore a backup. SQL restores create a new database. Redis restores replace all keys after taking a safety snapshot.
- **AI help.** Save a test host and follow the [AI setup guide](ssh-mcp.en.md) to share that connection with your assistant.
