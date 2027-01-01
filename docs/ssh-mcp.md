# 让 Codex、Claude Code 或 Cursor 帮你查服务器上的问题

[StarSSH 首页](../README.md) · [English](ssh-mcp.en.md) · [第一次连接](getting-started.md) · [撤销授权](#授权范围与撤销)

StarSSH 通过 MCP 让 AI 助手复用你已登录的 SSH 连接。设置好后，**在你平时使用的 AI 助手里提问**。登录和验证码由 StarSSH 处理，服务器上不用额外安装 AI 服务或开放端口。

开始前请准备一个可信的 AI 客户端。它要能通过 MCP 调用本机的 StarSSH，查看远程文件时还要能在电脑上运行 `ssh` 等工具。请先用权限受限的测试账号，避免把敏感文件或日志发给模型服务商。

## 先授权一台测试机

1. 按[第一次连接图解](getting-started.md)选择「保存并连接」。如果上次点的是「仅连接」，需要先保存这台主机。保持 StarSSH 打开，方便确认指纹或输入验证码。
2. 点左上角的「StarSSH」，进入「AI / MCP → 连接 ID → 生成 ID」。选「单台服务器」，在「保存连接」里选中测试机，填一个自己认得的显示名称，再点「生成」。
3. 在列表里找到这条授权，确认显示「本机可用」。旁边的「复制 ID」会在[验证连接](#验证连接)时用到。连接 ID 代表访问权限，请只提供给你信任的客户端。

<p align="center">
  <img src="screenshots/ai-host.png" width="460" alt="生成 AI 连接 ID 窗口，授权范围为单台服务器，所选连接为测试机，显示名称为测试机日志分析">
</p>

如果目标主机和端口没有指纹记录，AI 连接时默认会请你核对。可在「偏好设置 → 服务器指纹」开启「AI 连接无指纹记录的服务器时自动确认」。开启后会直接信任并保存首次收到的指纹，可能误信冒充的服务器。指纹变化仍需核对，连接 ID 授权和验证码要求保持不变。

## 为默认分组生成 ID

**先升级所有同步设备。** v0.2.8 及更早版本收到默认分组 ID 后会暂停配置同步，升级客户端后才能继续。

在「连接管理 → 分组管理」里右键「默认分组」，选择「MCP 连接 ID → 生成 ID」。也可以在「AI / MCP → 连接 ID → 生成 ID」中选择「分组 → 默认分组」。

AI 可以查看组内服务器的名称和备注，并连接这些服务器。新建连接和移除最后一个分组的连接都会默认加入此组。若要排除某台服务器，先为它选择其他分组，再取消勾选「默认分组」。

## 在另一台电脑上使用同一个 ID

登录同一同步账号后，在「AI / MCP → 连接 ID」找到显示「本机未授权」的条目。打开「允许本机使用」，核对目标后点「授权本机」。分组 ID 会随分组改名。每台电脑仍需为自己的 AI 客户端配置本机的 MCP 启动路径。

## 选择一个 AI 客户端

点「AI / MCP → MCP 配置 → 复制配置」。这份配置告诉助手怎样启动 StarSSH 的本地 MCP 服务。它和上一步的连接 ID 用途不同。

**只看你正在使用的那一节**　[Codex](#codex) · [Claude Code](#claude-code) · [Cursor](#cursor)

以下例子使用虚构的 Ubuntu 用户 `alice`。把示例里的程序路径（`command`）和数据目录（`--data-dir` 后面的值）换成刚刚复制的实际路径。保留其他服务的配置。这里无需填写 SSH 密码、私钥内容或连接 ID。

### Codex

在 [Codex 配置](https://developers.openai.com/codex/config-reference/) `~/.codex/config.toml` 中添加以下条目。Windows 路径可以使用 TOML 单引号字符串，保留单个反斜杠。

```toml
[mcp_servers.star-ssh]
command = '/usr/bin/star-ssh'
args = ['mcp', '--data-dir', '/home/alice/.local/share/com.starssh.app']
```

### Claude Code

在你使用 [Claude Code](https://code.claude.com/docs/en/mcp) 的项目目录中注册本地 stdio 服务。`--` 之后依次是程序路径和参数。

```sh
claude mcp add --transport stdio star-ssh -- "/usr/bin/star-ssh" mcp --data-dir "/home/alice/.local/share/com.starssh.app"
```

### Cursor

把 `star-ssh` 条目合并到 [Cursor 的 MCP 配置](https://cursor.com/docs/context/mcp) `~/.cursor/mcp.json` 的 `mcpServers` 下。StarSSH 复制的内容开头有两行 `//` 使用提示，写入严格 JSON 时请删去这两行。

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

**Windows 和 WSL**　Windows 原生客户端可直接采用 StarSSH 生成的两个 Windows 路径。若客户端在 WSL 中启动 Windows 版 StarSSH，只把 `command` 转为 `/mnt/c/.../star-ssh.exe` 等挂载路径，`--data-dir` 后保留 Windows 路径。使用网关时查看 `gateway.environmentNote`，不要假定 WSL 的 `127.0.0.1` 就是 Windows 主机。

## 验证连接

重新加载客户端的 MCP 配置，确认能看到 `star-ssh`。在 StarSSH 的「连接 ID」里复制测试机的 ID。

**首次查询前**　成功调用 `ssh_session_status` 也会按需启动本机 SSH 网关。为支持 WSL，网关在运行 StarSSH 的电脑上监听所有 IPv4 接口的随机端口。客户端会收到连接标识和本机网关密钥路径，即使你要求它不在回复中显示这些信息。

在助手的对话中发送下面这段话，把「我的单机连接 ID」换成刚复制的 ID。

> 只调用 StarSSH 的 ssh_session_status，参数 id 为「我的单机连接 ID」。只告诉我连接是否可复用，不要新建会话，不要输出网关配置。

如果没有可复用的会话，只说明本机当前没有现成的连接，无法据此判断服务器是否在线。确认 ID 显示「本机可用」后，就可以试一次远程任务。助手可直接调用 `ssh_session_open` 建立或复用会话，无需先查状态。

选一份不含隐私或凭据的测试日志，将下面的路径换成实际文件路径。

> 使用刚才授权的测试机。先列出你准备执行的只读命令，等我确认后，再查看 ~/demo/app.log 的最后 30 行，归纳最近一条错误。不要改文件或重启服务。

第二个任务需要客户端有本地命令执行能力。MCP 负责建立会话，实际读写通过系统的 `ssh`、`scp`、`sftp` 等工具连接网关。AI 通道不会自动继承桌面终端的历史输出或当前目录，请给出明确路径。

<details>
<summary>排查接入问题时，查看 MCP 工具和本机网关参数</summary>

重新加载客户端的 MCP 配置，确认 `star-ssh` 下有这三个[工具](../src-tauri/src/mcp_server.rs)。

| 工具 | 传入参数 | 实际行为 |
| --- | --- | --- |
| `ssh_session_status` | 单机 `id`，或分组 `id` 和 `serverId` | 查询本机的共享会话状态，返回网关信息。不会向远端发起连通性探测。 |
| `ssh_session_open` | 单机 `id`，或分组 `id` 和 `serverId` | 建立或复用已认证的 SSH 连接，返回本机网关配置。 |
| `ssh_group_list` | 分组 `id` | 列出该组当前的服务器名称、备注和 `serverId`，用于选定目标。 |

- 只查询分组成员时，调用 `ssh_group_list` 即可。查询会话以 `connected` 为准，未连接时也可能收到 `gateway`。
- 连接网关时原样使用 `gateway.user` 和 `gateway.port`。把 `gateway.identityFile` 作为 `-i` 的单个参数传入，手写命令时给含空格的路径加上引号。无需读取或粘贴私钥内容。
- `gateway.examples` 中带 `-F` 的示例需要先把 `gateway.sshConfig` 保存为独立的临时文件。若从 WSL 访问 Windows 网关，按 `gateway.environmentNote` 选择地址并使用 `gateway.sshConfigWsl`。用完删除临时文件，避免覆盖现有配置。

</details>

## 授权范围与撤销

- 提示词中的「只读」表达了操作意图。实际权限由 SSH 账号决定。需要强制只读时，在服务器上限制该账号的权限。
- 分组 ID 会覆盖之后加入该组的主机。同一条连接可加入多个分组，移出其中一组后，其他已授权的分组 ID 和单机 ID 仍能访问它。
- 客户端可能把收到的日志、文件或元数据发送给模型服务商。请避免在公开聊天、仓库或工单中分享 ID、配置和真实输出。
- 请仅允许可信本机环境访问网关并保护本地数据目录。详见[安全与隐私](../SECURITY.md#ai--mcp-授权)。
- 在「AI / MCP → 连接 ID」关闭「允许本机使用」只会阻止这台电脑的新访问。点垃圾桶并确认「从所有设备删除」，其他设备在下次同步后生效。还要结束正在使用的会话时，请关闭相关客户端、断开会话并核对远端任务。
