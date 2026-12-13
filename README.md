<h1 align="center"><img src="public/star-ssh.svg" width="36" alt=""> StarSSH</h1>

<p align="center"><strong>左边拖文件，右边看日志。双击打开配置文件，改完直接存回服务器。</strong></p>

<p align="center">一款管理服务器的开源 SSH 客户端，适用于 Windows 和 Ubuntu。免费使用，无需注册，服务器上不用额外装常驻程序。</p>

<p align="center">
  <a href="https://github.com/qiweiff/star-ssh/releases/latest"><strong>下载 Windows / Ubuntu 版</strong></a> ·
  <a href="docs/getting-started.md">第一次连接图解</a> ·
  <a href="#让-ai-帮你查问题">用 AI 查问题</a> ·
  <a href="README_EN.md">English</a>
</p>

[![StarSSH 已连接到“我的网站”。左边选中了 logo.png，右边的访问记录却显示找不到 Logo.png](docs/screenshots/website.png)](docs/screenshots/website.png)

**图片明明已经传上去了，为什么网页上还是看不到？** 上图是一个演示网站。左边的文件叫 `logo.png`，右边两条红色的 `404` 显示网页要找的是 `Logo.png`。这台服务器区分大小写，一个字母就让网页找不到图了。

双击左边的 [`index.html`](docs/screenshots/website-edit.png)，把第 10 行的图片名改成小写，按 `Ctrl+S` 保存。关掉编辑器，回到终端。刷新网页后，看看 `/logo.png` 的访问记录有没有变成 `200`（请求成功）。

## 第一次连接

1. 在[下载页](https://github.com/qiweiff/star-ssh/releases/latest)选**自己电脑**对应的安装包。Windows x64 选 `.exe`，Ubuntu amd64 选 `.deb`。界面为简体中文。
2. 点「新建连接」，填服务器地址、端口和账号，选密码或私钥。想先试试就点「仅连接」，下次还想用就点「保存并连接」。
3. 首次连接时，通过服务商控制台或管理员核对服务器指纹，确认连对了机器再继续。左边看到文件列表、右边出现命令提示符，就可以开始了。

[各项怎么填、如何核对安装包、连不上怎么办 →](docs/getting-started.md)

## 平时可以怎么用？

- **传文件。** 把电脑上的文件拖进左侧目录就能上传。要把备份带回电脑，右键选「下载」。文件传输使用 SFTP。
- **改配置。** 双击文本文件直接编辑。保存时如果发现别人也改过文件，StarSSH 会先问你是否覆盖。
- **少敲一长串路径。** 在左边找到文件夹，右键选「打开终端」，新终端就从这个目录开始。
- **同时管几台机器。** 把家里的 NAS、个人网站和测试机[按用途分组](docs/screenshots/connections.png)，每台机器开一个标签。点左上角的星标就能回去选另一台。
- **少打重复的命令。** 把常用的查日志、看磁盘空间等命令存进「脚本库」，下次从左侧的「+」就能找到。
- **查服务器为什么变慢。** 在 Linux 上开启可选的管理功能后，可以看哪个进程最占内存、查 Docker 容器日志，还能管理网站和证书。

## 让 AI 帮你查问题

如果你已经在用 **Codex、Claude Code 或 Cursor**，可以通过 MCP 授权它访问一台测试机。助手能通过你已登录的 SSH 连接单独查看文件。你可以在终端里继续看日志，像平时一样在助手里提问。

> 测试站首页的图片打不开。先告诉我你想检查哪些文件，等我同意后，再核对首页里的图片名和目录里的实际文件名。只解释原因，别改文件。

AI 助手需要另行配置，日常连接和传文件都用不到它。你不用把 SSH 密码或私钥贴进对话。**助手能做什么取决于服务器账号的权限**，一句「别改文件」无法强制只读。日志和文件内容可能发给模型服务商，建议先用权限受限的测试账号。

[连接自己的 AI 助手，了解授权和撤销方式 →](docs/ssh-mcp.md)

## 服务器上会多装东西吗？

**日常开终端、传文件和改配置，服务器上无需安装 StarSSH，也不用额外开放端口。** 我们用 1 核、512 MiB 的 Debian 测试机验证过，普通连接没有创建 StarSSH 数据目录。

想用进程管理器或 Docker 面板，可以[只为这台机器开启辅助程序](docs/getting-started.md#以后用得上的设置)。这次实测它和配套文件共占 **7.49 MiB 磁盘**，查询结束后没有观察到辅助程序常驻。关闭开关后文件仍会保留，已经托管的网站和服务也会继续运行。

[查看服务器端占用实测](docs/server-footprint.md) · [了解如何停用和清理](SECURITY.md#远端-helper-和-nginx)

## 保存的连接会上传吗？

你保存的连接默认只留在这台电脑上。需要多台电脑共用时，可以[自建同步服务](backend/README.md)并主动开启同步。同步内容包括保存的登录凭据，使用前请先阅读[数据和隐私说明](SECURITY.md)。

---

[反馈问题](https://github.com/qiweiff/star-ssh/issues) · [私下报告安全问题](SECURITY.md#报告安全问题) · [从源码运行与参与开发](CONTRIBUTING.md) · [Apache 2.0 许可证](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
