<h1 align="center"><img src="public/star-ssh.svg" width="36" alt=""> StarSSH</h1>

<p align="center"><strong>Drag files in on the left. Watch logs on the right. Double-click a file to edit it on the server.</strong></p>

<p align="center">A free, open-source SSH client for Windows and Ubuntu. No sign-up or always-on agent on your server. The interface is in Simplified Chinese.</p>

<p align="center">
  <a href="https://github.com/qiweiff/star-ssh/releases/latest"><strong>Download for Windows or Ubuntu</strong></a> ·
  <a href="docs/getting-started.en.md">First connection with screenshots</a> ·
  <a href="#ask-your-ai-assistant">Use AI</a> ·
  <a href="README.md">简体中文</a>
</p>

[![StarSSH shows logo.png selected on the left and two failed requests for Logo.png in the access log on the right](docs/screenshots/website.png)](docs/screenshots/website.png)

**You uploaded a logo. Why is it missing from the website?** On this demo server, the file on the left is called `logo.png`. The two red `404` entries on the right show the page asking for `Logo.png`. On this server, that capital L matters.

Double-click [`index.html`](docs/screenshots/website-edit.png), change the filename on line 10 to lowercase and press `Ctrl+S`. Close the editor to return to the terminal. Refresh the page and look for a `200` (success) next to `/logo.png`.

## First connection

1. [Download the installer](https://github.com/qiweiff/star-ssh/releases/latest) for **your computer**. Choose the `.exe` for Windows x64 or the `.deb` for Ubuntu amd64.
2. Click **新建连接** (New connection). Enter your server address, SSH port and username. Choose password or private key. Click **仅连接** to try it once or **保存并连接** to save the connection for next time.
3. Check the host fingerprint against your provider’s dashboard or ask your administrator to confirm it before accepting. Look for a file list on the left and a shell prompt on the right.

[See the form, check your download or troubleshoot a connection →](docs/getting-started.en.md)

## Everyday tasks

- **Move files.** Drop a file from your computer into a folder on the left to upload over SFTP. To bring a backup home, right-click it and choose **下载** (Download).
- **Edit a configuration file.** Double-click a text file to edit it in place. If someone else changed it while you were editing, StarSSH asks before overwriting it.
- **Skip typing long paths.** Right-click a folder and select **打开终端** (Open terminal). A new terminal starts in that directory.
- **Switch between machines.** [Group saved connections](docs/screenshots/connections.png) for your home NAS, website and test server. Each opens in its own tab. Click the star in the top left to pick another host.
- **Reuse commands.** Save frequent tasks like checking disk space in **脚本库** (Script library). Open it again from the **+** menu on the left.
- **Investigate a slowdown.** On Linux, optional panels show which processes use the most memory and let you read Docker logs, manage websites and check certificates.

## Ask your AI assistant

If you already use **Codex, Claude Code or Cursor**, you can give it access to a single test server through StarSSH’s built-in MCP server. It can reuse your existing SSH connection on a separate channel while you keep watching the logs.

> The logo on my test site is missing. Show me which files you’d like to inspect and wait for my approval. Then compare the image name in the home page with the filename on disk. Explain the difference and leave the files unchanged.

You supply the AI client. It’s optional, and you can keep your SSH password and private key out of chat. **The SSH account determines what the assistant can do.** Asking it to read only won’t enforce permissions. Start with a restricted test account and consider which files and logs your AI provider might receive.

[Connect your assistant and learn how to revoke access →](docs/ssh-mcp.en.md)

## What runs on my server?

**Terminal sessions, file transfers and remote editing need no StarSSH installation or extra listening port on the server.** On our one-core Debian test host with 512 MiB of RAM, a basic shell and SFTP session created no StarSSH data directory.

For the process and Docker panels, you can [enable a helper for an individual host](docs/getting-started.en.md#when-you-need-more). On our test host, the helper and its metadata used **7.49 MiB of disk**. We saw no helper process while idle after the checks. Disabling transfers leaves those files in place. Websites and services you set up can keep running.

[Server measurements](docs/server-footprint.md#english-summary) · [How to disable and remove the helper](SECURITY.md#远端-helper-和-nginx)

## Do saved connections leave my computer?

They stay on your computer by default. To use them on several machines, you can [host a sync service](backend/README.md) and opt in. Sync includes saved login credentials. Review the [privacy notes](SECURITY.md) first.

---

[Report a problem](https://github.com/qiweiff/star-ssh/issues) · [Report a security issue privately](SECURITY.md#报告安全问题) · [Build and contribute](CONTRIBUTING.md) · [Apache 2.0 license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
