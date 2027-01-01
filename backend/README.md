# 自建 StarSSH 配置同步服务

[English](README_EN.md)

想让几台电脑共用连接和脚本，只需在一台可信的机器上部署一次。日常 SSH 和 SFTP 无需部署同步服务，也无需在每台被管理的服务器上安装它。

> [!WARNING]
> **服务开放注册。任何能访问服务的人都可以创建自己的账号，首个账号注册后仍然如此。** 陌生人注册会占用你的服务器资源。请先在 VPN、防火墙或反向代理上限制来源，再允许其他设备访问。HTTPS 负责传输加密，无法限制注册。

> [!IMPORTANT]
> **v0.2.0 使用新版同步接口，不能与 v0.1.x 混用。** 请先让各台电脑完成同步并退出客户端，停服备份整个 `data/`，再按[备份与更新](#备份与更新)升级服务，最后升级全部桌面端，并重启正在运行的 AI 客户端以载入新版 MCP 服务。原账号、数据库和主密钥继续使用。若反向代理限制路径，请放行 `/v3/`。只使用本地连接的用户可直接更新桌面端。

## 在 StarSSH 应用商店安装

1. 在一台可信服务器上以 root 连接，打开「应用商店 → StarSSH Sync」。如果缺少 Docker 或 Compose，先按卡片提示完成安装。
2. 选择监听方式并点「安装并启动」。默认只监听这台服务器的 `127.0.0.1:14403`。也可选择「所有网卡」（IPv4）、「指定 IP」（IPv4 或 IPv6）或「不映射端口」。同步服务开放注册，请限制访问来源。健康检查通过后，打开「管理」。
3. 在「连接同步服务」填写域名，点「配置 HTTPS 网站」，选择证书并保存。选择「不映射端口」时，请在管理页显示的 Docker 网络内配置反向代理，转发到 `http://app:14403`。已有反向代理时可以直接填写它的 HTTPS 地址。确认域名后点「使用此同步服务」，在配置同步页手动注册或登录。

安装后可在「管理 → 修改监听」更换地址或端口。重建容器会保留数据卷。更改后请同步检查反向代理目标和防火墙规则。

商店使用独立的 Docker 数据卷 `starssh-compose-star-ssh-sync_data`。备份时先停止服务并备份整个卷。卸载会保留数据卷，重装会复用它。如需清空服务端数据，卸载后在「应用商店 → 全部应用 → StarSSH Sync」点「删除数据卷」，核对服务器并输入完整卷名确认。**这会永久删除卷内所有账号和同步数据。** 商店不会接管你之前手动部署的服务。以下是手动部署方式。

## 方式一　Docker Compose

新建一个空目录，从 [GitHub Releases](https://github.com/qiweiff/star-ssh/releases/latest) 下载 `compose.yaml` 和 `SHA256SUMS` 放进去。也可以在 Linux 终端直接运行以下命令。

```sh
mkdir -p star-ssh-sync && cd star-ssh-sync
base=https://github.com/qiweiff/star-ssh/releases/latest/download
curl -fLO "$base/compose.yaml" &&
curl -fLO "$base/SHA256SUMS" &&
sha256sum --check --ignore-missing SHA256SUMS &&
docker compose up -d
docker compose ps
```

看到 `healthy` 即可连接。Docker 会根据主机选择 amd64 或 arm64 镜像。无需克隆仓库、编译代码或创建 1Panel 网络。Release 附件固定镜像版本，想跟随最新正式版可以复制[使用 latest 的完整编排](https://github.com/qiweiff/star-ssh/blob/main/backend/deploy/compose.yaml)。

- 默认只发布到宿主机的 `127.0.0.1:14403`。端口冲突时，在编排同目录的 `.env` 中写入 `STAR_SSH_SYNC_PORT=14404`，重新运行 `docker compose up -d`。
- `./data` 是专用数据目录，容器中的服务使用 UID/GID 1001。不要把已有的其他目录挂载到 `/app/data`。查看日志用 `docker compose logs --tail 100`。
- 反向代理也在容器中时，代理的 `127.0.0.1` 指向代理容器自己。请让代理与同步服务加入同一个受信任的 Docker 网络，转发到 `http://star-ssh-sync:14403`。同一网络中的容器也能访问注册接口。

## 方式二　直接运行 Linux 可执行文件

适合不使用 Docker 的服务器。运行 `uname -m` 确认架构，下载对应压缩包和同一版本的 `SHA256SUMS`。服务自带 SQLite，运行时无需安装 Rust 或单独的数据库。

| 服务器架构 | 下载 |
| --- | --- |
| x86_64 | [star-ssh-sync-linux-amd64.tar.gz](https://github.com/qiweiff/star-ssh/releases/latest/download/star-ssh-sync-linux-amd64.tar.gz) |
| aarch64 | [star-ssh-sync-linux-arm64.tar.gz](https://github.com/qiweiff/star-ssh/releases/latest/download/star-ssh-sync-linux-arm64.tar.gz) |

在专用目录中用普通用户运行。以下示例适用于 x86_64，ARM 主机将 `amd64` 换为 `arm64`。

```sh
sha256sum --check --ignore-missing SHA256SUMS &&
tar -xzf star-ssh-sync-linux-amd64.tar.gz &&
./star-ssh-sync
```

默认前台运行，数据放在当前工作目录的 `data/`。长期运行时可交给 systemd 管理，固定工作目录或将 `STAR_SSH_SYNC_DATA_DIR` 设为绝对路径。可用 `STAR_SSH_SYNC_ADDR` 改监听地址，用 `STAR_SSH_SYNC_LOG_DIR` 指定日志目录。

## 在 StarSSH 中连接

1. 在同步服务器上执行 `curl -fsS http://127.0.0.1:14403/health`，确认返回内容包含 `"ok":true`。
2. 客户端就在这台电脑上时，可以填写 `http://127.0.0.1:14403`。其他设备必须使用 HTTPS。例如将 `https://sync.example.com` 通过宿主机上的反向代理转发至 `http://127.0.0.1:14403`，使用客户端信任的证书并限制访问来源。内网 IP 也不能直接使用 HTTP。
3. 在第一台电脑的「配置中心 → 配置同步」填写服务根地址，点击「注册并启用」。无需添加 `/v3` 或 `/health`。在其他电脑使用相同地址和账号「登录并启用同步」。

首个账号沿用本机已有配置，其他账号使用独立的配置目录。配置内容由客户端加密，服务端能看到条目标识和版本元数据。建议启用双重验证并离线保存恢复码。

## 备份与更新

先停止服务，备份整个 `data/` 目录，包含数据库 `v2/sync.sqlite` 和首次启动自动生成的主密钥 `v2_master_key`。若自行设置了 `STAR_SSH_SYNC_MASTER_KEY`，请另外安全备份该值。它必须是 32 个随机字节的 Base64 编码，重启和恢复时必须使用原密钥。不要同时运行两个进程读写同一份数据。

- **Compose**　执行 `docker compose stop`，备份后用新版本的 `compose.yaml` 替换原文件，保留原目录和 `.env`。执行 `docker compose pull && docker compose up -d`。
- **可执行文件**　停服备份后校验并解压新包，替换程序，从原工作目录启动。再次检查 `/health`。

### 从 Go 版升级到 Rust 版

Rust 版继续使用原来的 `v2/sync.sqlite`、主密钥和 `/v3` 接口。停服备份后，沿用同一个数据目录、启动参数和密钥即可。账号、双重验证、未过期的会话和配置历史都能保留。正在进行的登录或改密需重新开始。

升级后，使用原账号检查历史版本，再同步一条测试记录。若需要回退到 v0.2.32，请先停服备份当前数据，换回原程序或镜像，保持数据目录和主密钥不变。直接覆盖为升级前的数据库会丢失此后的更改。

启动时报主密钥缺失或无法解锁时，先核对工作目录、挂载目录和 `STAR_SSH_SYNC_MASTER_KEY`。不要删除数据库或生成替代密钥。如果使用 `.env`，请保留原文件。解析失败会停止启动，以免创建空库。

[跨版本兼容与性能报告](https://github.com/qiweiff/star-ssh/blob/main/docs/sync-rust.md) · [源码构建与协议说明](README_EN.md#development)
