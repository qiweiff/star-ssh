# 用 Codex、Claude Code 或 Cursor 通过 MCP 连接 SSH 服务器

[StarSSH 首页](../README.md) · [English](ssh-mcp.en.md) · [服务器占用实测](server-footprint.md)

StarSSH 是带有本地 MCP Server 的开源 SSH 客户端。它适合已经在用 AI 编程助手、希望让助手复用桌面 SSH 连接的人。AI 客户端通过标准输入输出（stdio）启动 StarSSH 提供的 Model Context Protocol 服务。远端沿用已有的 SSH 服务，无需为 MCP 安装 StarSSH helper 或开放额外端口。

例如，你在终端里看到了应用报错，可以让助手用独立通道查看同一台测试机的日志。一次性验证码（OTP）在 StarSSH 中处理，助手无需知道远端私钥或密码。请把连接 ID 当作敏感授权信息。

## 先授权一台测试机

1. [安装 StarSSH](https://github.com/qiweiff/star-ssh/releases/latest)，用权限受限的 SSH 账号「保存并连接」。通过可信渠道核对主机指纹。需要交互认证时，保持桌面应用打开。
2. 打开「配置中心 → AI / MCP → MCP 配置 → 复制配置」。其中 `command` 是本机程序路径，`args` 包含 `mcp`、`--data-dir` 和应用数据目录。
3. 在「连接 ID → 生成 ID」中选择单台服务器，给这次授权起一个容易识别的名字。只在受信任的客户端中使用这个 ID。

## 选择一个 AI 客户端

以下示例使用 Ubuntu 上的虚构本地用户 `alice`。**请将程序路径和数据目录都替换成上一步复制的实际值**，尤其是 Windows 用户。保留已有的其他 MCP 服务配置。无需在配置文件里填写 SSH 凭据或连接 ID。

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

重新加载客户端的 MCP 配置，确认 `star-ssh` 下有这三个[工具](../src-tauri/src/mcp_server.rs)。

| 工具 | 传入参数 | 实际行为 |
| --- | --- | --- |
| `ssh_session_status` | 单机 `id`，或分组 `id` 和 `serverId` | 查询本机的共享会话状态，返回网关信息。不会向远端发起连通性探测。 |
| `ssh_session_open` | 单机 `id`，或分组 `id` 和 `serverId` | 建立或复用已认证的 SSH 连接，返回本机网关配置。 |
| `ssh_group_list` | 分组 `id` | 列出该组当前的服务器名称、备注和 `serverId`，用于选定目标。 |

**首次查询前**　成功调用 `ssh_session_status` 也会按需启动本机 SSH 网关。为支持 WSL，网关在运行 StarSSH 的电脑上监听所有 IPv4 接口的随机端口。客户端会收到连接标识和本机网关密钥路径，即使你要求它不在回复中显示这些信息。

先用单机 ID 测试，替换下面的占位符。

> 只调用 StarSSH 的 ssh_session_status，参数 id 为「我的单机连接 ID」。只告诉我连接是否可复用，不要新建会话，不要输出网关配置。

再试一个远程任务。请选择不包含隐私或凭据的测试日志。

> 使用刚才授权的测试机。先列出你准备执行的只读命令，等我确认后，再查看 ~/demo/app.log 的最后 30 行，归纳最近一条错误。不要改文件或重启服务。

第二个任务需要客户端有本地命令执行能力。MCP 负责建立会话，实际读写通过系统的 `ssh`、`scp`、`sftp` 等工具连接网关。AI 通道不会自动继承桌面终端的历史输出或当前目录，请给出明确路径。

按返回的 `gateway.sshConfig` 选择地址、端口和 `gateway.user`，通过 `gateway.identityFile` 引用本机密钥。WSL 下参考 `gateway.sshConfigWsl` 和返回的 `gateway.identityFileWsl`（如有）。无需复制密钥内容。

## 授权范围与撤销

- 提示词中的「只读」表达了操作意图。实际权限由 SSH 账号决定。需要强制只读时，在服务器上限制该账号的权限。
- 分组 ID 会覆盖之后加入该组的主机。客户端可能把收到的日志、文件或元数据发送给模型服务商。请避免在公开聊天、仓库或工单中分享 ID、配置和真实输出。
- 请仅允许可信本机环境访问网关并保护本地数据目录。详见[安全与隐私](../SECURITY.md#ai--mcp-授权)。
- 在「AI / MCP → 连接 ID」关闭「允许使用」或删除 ID 可阻止新访问。还要结束正在使用的会话时，请关闭相关客户端、断开会话并核对远端任务。
