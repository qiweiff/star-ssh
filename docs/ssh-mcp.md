# 让 Codex、Claude Code 或 Cursor 帮你查服务器上的问题

[StarSSH 首页](../README.md) · [English](ssh-mcp.en.md) · [第一次连接](getting-started.md) · [撤销授权](#授权范围与撤销)

AI 助手通过 MCP 访问你授权的服务器。StarSSH 按需在后台建立或复用 SSH 连接，无需提前打开终端。设置好后，**在你平时使用的 AI 助手里提问**。登录和验证码由 StarSSH 处理，服务器上不用额外安装 AI 服务或开放端口。

开始前请准备一个可信的 AI 客户端。它要能通过 MCP 调用本机的 StarSSH，如要用原始 SSH 网关，还需要在电脑上运行 `ssh` 等工具。请先用权限受限的测试账号，避免把敏感文件或日志发给模型服务商。

## 先授权一台测试机

1. 按[第一次连接图解](getting-started.md)选择「保存并连接」。如果上次点的是「仅连接」，需要先保存这台主机。保持 StarSSH 打开，方便确认指纹或输入验证码。
2. 点左上角的「StarSSH」，进入「AI / MCP → 连接 ID → 生成 ID」。选「单台服务器」，在「保存连接」里选中测试机，填一个自己认得的显示名称，再点「生成」。
3. 在列表里找到这条授权，确认显示「本机可用」。旁边的「复制 ID」会在[验证连接](#验证连接)时用到。连接 ID 代表访问权限，请只提供给你信任的客户端。

已有保存的连接时，也可以右键点击窗口顶部对应的 SSH 标签，选择「打开 MCP」，查看和管理该连接的 ID。打开弹窗不会自动生成 ID 或修改授权。

<p align="center">
  <img src="screenshots/ai-host.png" width="460" alt="生成 AI 连接 ID 窗口，授权范围为单台服务器，所选连接为测试机，显示名称为测试机日志分析">
</p>

如果目标主机和端口没有指纹记录，AI 连接时默认会请你核对。可在「偏好设置 → 服务器指纹」开启「AI 首次连接时自动信任指纹」。开启后会直接信任并保存首次收到的指纹，可能误信冒充的服务器。指纹变化仍需核对，连接 ID 授权和验证码要求保持不变。

## 为默认分组生成 ID

**先升级所有同步设备。** v0.2.8 及更早版本收到默认分组 ID 后会暂停配置同步，升级客户端后才能继续。

在「连接管理」里，点击「默认分组」标题右侧的「MCP」，再点「生成 ID」。也可以右键点击分组标题，选择「MCP 连接 ID」，或在「AI / MCP → 连接 ID → 生成 ID」中选择「分组 → 默认分组」。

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

### 减少同一任务中的重复询问

在「StarSSH → 偏好设置 → AI / MCP」中可以分别开启以下两项。两项默认关闭，仅在本机保存。更改后，请在 AI 客户端重新连接 StarSSH MCP。

- **同一任务内减少重复确认**　让 AI 在已授权的服务器和任务范围内连续完成常规步骤。例如，排查故障时可连续查询状态、查看日志摘要。目标不明确、要超出授权范围或新增重启服务、删除数据等高风险操作时，仍应先征得你的同意。单独开启此项，AI 仍需你明确要求才能使用原始 SSH / SFTP。
- **缺少对应工具时使用 SSH / SFTP**　请先明确授权任务、服务器和操作范围，并在该连接 ID 的「管理权限」中单独开启「原始 SSH / SFTP」。AI 应先查询 `starssh_actions`，关键词未命中时核对完整目录。只有确认缺少对应操作，才可以通过原始网关完成这一步，无需再问你是否使用 SSH / SFTP。其余步骤仍优先使用管理工具。

已有对应操作但未获授权、被拒绝、需要审批、执行失败或结果未知时，AI 不得改用 SSH / SFTP 绕过管理流程。**这两个开关仅调整 MCP 提示词。** AI 是否遵守取决于模型能力和客户端规则。连接权限、StarSSH 审批和客户端自身的确认要求保持不变。

### 先试只读巡检

新 ID 默认选择「只读巡检」。在「管理权限」里可以改成「日常运维」「完整管理」或逐项选择。已有的原始 SSH 授权保持原样，升级后请逐条核对。其他设备同步来的 ID 需要本机启用。管理权限、原始 SSH 开关和本机资源授权分别在每台电脑设置。

> 用 StarSSH 的 starssh_actions 查一下有哪些操作。用我的测试机 ID 调用 desktop.version，再查 helper.status。只告诉我版本和远端辅助程序是否就绪，先不要安装任何东西。

`desktop.version` 只确认本机工具和授权可用。`helper.status` 会连接目标。远端管理沿用 SSH，部分操作需要在连接的「高级功能」中允许传输 helper。缺少或版本不兼容时，可让 AI 单独申请 `helper.prepare`，在「AI / MCP → 操作记录」核对后执行。查操作清单不会连接服务器。

### 让 AI 提交变更

以 Redis 为例，请先在测试机上准备好 Docker 和 Compose。保持 StarSSH 桌面端运行，在「管理权限 → 自定义」中选中 `compose.redisConnect` 并补齐关联操作。原始 SSH / SFTP 可保持关闭。

> 用 StarSSH 查询应用目录版本和 Redis 状态。需要安装时，只监听服务器的 127.0.0.1，端口 6379，转发到我电脑的 127.0.0.1 端口 16379。先用 compose.redisConnect 给出计划。我确认后再提交，最后告诉我 Redis 是否有响应。

请在「AI / MCP → 操作记录」中核对目标、影响和参数，再点「确认执行」。工作流复用健康且监听匹配的实例。已有实例、保留卷或冲突规则会限制重装。Docker 缺失、已有监听需要改动时，分别审批对应操作。转发失败会保留 Redis 和数据，查看 `forward.list` 后单独处理转发。连通检查只发送 PING，收到需要认证的响应也表示服务可达，尚未验证密码。

| 工具 | 何时使用 |
| --- | --- |
| `starssh_actions` | 传 `search` 查模块、动作名或中文关键词，查看字段、权限和依赖。 |
| `starssh_query` | 传 `id`、`action`、`args` 查询。分组还要传 `serverId`。列表可传 `offset` 和 `limit`。 |
| `starssh_plan` | 与查询的目标格式相同。预检变更，返回 `planId`。 |
| `starssh_apply` | 使用同一目标，传 `taskId`，值就是 `planId`。重复提交同一个标识会返回任务状态。 |
| `starssh_task_status` | 跟进等待、进度和结果。`partial` 表示部分已生效，`unknown` 需先核实，`handedOff` 需在桌面继续。 |
| `starssh_task_cancel` | 取消待处理计划，或请求中断支持取消的执行步骤。已生效的更改不会自动回滚。 |

计划 10 分钟有效。日常运维可直接提交已授权的程序启停和重启。删除数据卷、分发证书、执行命令等操作需要在桌面确认。手动 DNS 会返回 TXT 和订单标识，解析生效后用原参数及 `orderId` 重新提交。日志返回统计摘要，读取文本片段另行确认。单次变更参数上限 96 KiB，更大文件走传输。口令、私钥文件和 DNS 凭据只在桌面输入。执行脚本、改定时任务、部署特权容器或改写文件也可能获得账号的执行能力，确认前请通读实际内容。

本机连接、脚本、密钥、文件传输和同步另需打开「允许申请使用本机资源」。桌面交接保留原有登录、确认和未保存提示。应用商店、集群签名、转发和人工核对需要打开 StarSSH。集群新增成员要分别提供主节点和目标的有效授权。查看[各模块范围与交互边界](mcp-coverage.md)。

### 后台端口转发

通过 `forward.*` 或 `compose.redisConnect` 启用的转发由 StarSSH 在后台运行。创建或启用时，请在「AI / MCP → 操作记录」核对监听地址、目标地址和转发方向。自定义权限需要同时勾选 `forward.list` 和要执行的转发操作。关闭服务器标签页或结束 AI 对话后，转发仍会运行。

- **查看和停止**　让 AI 用原连接 ID 查询 `forward.list`，找到规则后用 `forward.disable` 申请停用。也可以在该服务器的「端口转发」面板找到标有「MCP 后台」的规则，点「停用」保留规则，或点「删除」移除规则。
- **遇到冲突**　AI 不能接管桌面终端或其他授权正在运行的转发。先核对端口用途，避免中断其他任务。
- **断线或退出**　SSH 连接断开、授权失效或退出 StarSSH 后，后台转发停止。重新打开 StarSSH 不会自动启用已保存的规则，需要时可让 AI 用 `forward.enable` 申请启用。

### 可选的原始 SSH / SFTP

只有明确启用「原始 SSH / SFTP」才可使用下面的会话工具。允许后 AI 可以以登录账号直接执行命令和读写文件，管理计划与审批不会限制这个网关。

**首次查询前**　成功调用 `ssh_session_status` 也会按需启动本机 SSH 网关。为支持 WSL，网关在运行 StarSSH 的电脑上监听所有 IPv4 接口的随机端口。客户端会收到连接标识和本机网关密钥路径，即使你要求它不在回复中显示这些信息。

在助手的对话中发送下面这段话，把「我的单机连接 ID」换成刚复制的 ID。

> 只调用 StarSSH 的 ssh_session_status，参数 id 为「我的单机连接 ID」。只告诉我连接是否可复用，不要新建会话，不要输出网关配置。

如果没有可复用的会话，只说明本机当前没有现成的连接，无法据此判断服务器是否在线。确认 ID 显示「本机可用」后，就可以试一次远程任务。助手可直接调用 `ssh_session_open` 建立或复用会话，无需先查状态。

选一份不含隐私或凭据的测试日志，将下面的路径换成实际文件路径。

> 请通过原始 SSH 访问刚才授权的测试机。先列出你准备执行的只读命令，等我确认后，再查看 ~/demo/app.log 的最后 30 行，归纳最近一条错误。不要改文件或重启服务。

第二个任务需要客户端有本地命令执行能力。MCP 负责建立会话，实际读写通过系统的 `ssh`、`scp`、`sftp` 等工具连接网关。AI 通道不会自动继承桌面终端的历史输出或当前目录，请给出明确路径。

<details>
<summary>排查接入问题时，查看 MCP 工具和本机网关参数</summary>

重新加载客户端的 MCP 配置，确认 `star-ssh` 下有上方六个管理工具和以下三个[连接工具](../src-tauri/src/mcp_server.rs)。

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

- 只读巡检限制的是这条 ID 的管理入口。若还开了原始 SSH、客户端持有其他授权或能直接访问本机凭据，请同时在服务器上限制账号权限。
- 分组 ID 会覆盖之后加入该组的主机。同一条连接可加入多个分组，移出其中一组后，其他已授权的分组 ID 和单机 ID 仍能访问它。
- 客户端可能把收到的日志、文件或元数据发送给模型服务商。请避免在公开聊天、仓库或工单中分享 ID、配置和真实输出。
- 请仅允许可信本机环境访问网关并保护本地数据目录。详见[安全与隐私](../SECURITY.md#ai--mcp-授权)。
- 在「AI / MCP → 连接 ID」关闭「允许本机使用」会阻止这台电脑的新访问，并停止该 ID 在本机运行的后台转发。点垃圾桶并确认「从所有设备删除」，其他设备在下次同步后生效。还要结束正在使用的会话时，请关闭相关客户端、断开会话并核对远端任务。
