# 为应用商店接入新应用

先根据程序的安装和运行方式选择接入办法。安装确认、传输进度、失败重试和状态刷新由商店统一处理，用户收起弹窗后仍能在卡片上查看进度。

| 应用形态 | 需要改动的位置 | 用户能做什么 |
| --- | --- | --- |
| 单文件 Linux 工具 | [独立应用仓库](https://github.com/qiweiff/star-ssh-appstore) 的签名目录 | 安装、切换版本、复制路径、卸载 |
| 单容器 HTTP 服务 | 在签名目录中声明 `docker-compose` 模板 | 安装、检查健康状态、启停、查看日志、配置 HTTPS 网站、保留数据卸载 |
| 一个或多个系统服务 | [本地清单](../helper/store-apps.json)、原生适配器和[前端注册表](../src/components/app-store/registry.ts) | 服务状态、启停、开机启动、日志、JSON 配置，可附加专用标签页 |
| 已有工作区的应用 | 注册表中的工作区入口，例如 Nginx、Docker | 继续使用原有的管理面板 |

## 单文件工具

上游须在 GitHub Release 的 `v主.次.修订` 标签下提供 `仓库名-linux-amd64` 和 `仓库名-linux-arm64` 两份独立的 ELF 可执行文件，每份不超过 64 MiB。复核上游、许可证、架构和 SHA-256 后，在目录中添加一个 `linux-binary` 条目并递增目录版本。客户端支持该适配器后，增加同类应用只需发布目录。

[目录验证](../src-tauri/src/app_store/catalog.rs)限定 ID、仓库名、版本和下载地址格式。[工具安装器](../helper/src/store/archive.rs)在目标机再次核对摘要和 ELF 架构，然后切换远端数据目录下的 `star-ssh-apps/<id>/active`。文件仅 root 可用。安装时不会运行程序、注册系统服务或修改 PATH。保留已有应用 ID 以便用户继续管理已装版本。

## 安装包和服务

商店以应用 ID 管理安装包。一个安装包可以包含零个、一个或多个受管服务。单文件工具没有服务，Xray-core 包含 `xray`，frp 包含 `frps` 与 `frpc`。Nginx 有独立工作区，继续使用「证书/网站」管理实例。

| 操作范围 | 示例 | 共同约束 |
| --- | --- | --- |
| 整个应用 | `app-store frp status` | 每个包只有一个安装目录、版本、操作锁和 `active` 链接。安装、切换版本和卸载作用于整个包 |
| 指定服务 | `app-store frp frpc logs`、`app-store xray xray read` | 只有本地清单声明的服务可以启停、设置自启、读取日志或读写配置 |

状态中的 `services` 以服务 ID 为键，每项包含运行状态、开机启动和是否已配置。包的 `state` 供商店卡片展示。卸载前要停止所有服务。切换版本默认也要全部停止，只有显式声明 `liveUpgrade` 的单服务应用支持运行中升级。所有服务都要先通过新版本的原生校验，才会切换安装包。卸载保留配置。

## 新增服务类应用

1. 在[本地清单](../helper/store-apps.json)登记应用 ID、`adapter`、首次支持的目录序号 `since`、压缩包扩展名 `archive` 和有序的 `services`。服务 ID 全局唯一，对应 `star-ssh-<服务 ID>.service`。前端、桌面端和远端 helper 共同使用这份随程序构建的清单。数据目录迁移会自动检查所有已登记的服务。
2. 在清单的 `github` 中固定上游仓库及两个架构的文件名。[客户端](../src-tauri/src/app_store/catalog.rs)只替换文件名里的 `{version}`，从该仓库的 `v{version}` Release 下载。在[独立仓库](https://github.com/qiweiff/star-ssh-appstore)登记相同的 ID 和适配器，补齐包校验与上游版本检查。签名目录只提供展示信息和版本摘要，按 ID 匹配，数组顺序只影响展示。服务名、命令、文件路径和可执行脚本都不能由签名目录指定。
3. 在 [helper](../helper/src/store/mod.rs) 扩展安装包提取规则，在原生服务管理模块为每个服务构造 `Managed`。声明系统服务单元、独立配置路径和隔离校验函数。按需提供初始配置、配置格式限制、外部安装检测、额外文件和锁。参考 [frp](../helper/src/store/frp.rs) 和 [Xray](../helper/src/store/native.rs)。按 [helper 变更说明](../AGENTS.md#helper-变更)更新协议版本并构建。
4. 在[前端注册表](../src/components/app-store/registry.ts)填写图标、分类和安装说明。[通用管理页](../src/components/app-store/AppManager.tsx)按清单提供服务切换、日志和 JSON 编辑。需要可视化表单时可以注入 `editor`，参考 [Xray 编辑器](../src/components/app-store/apps/xray/XrayEditor.tsx)。需要独立布局时可以提供 `manager`，复用 [useAppManager](../src/components/app-store/useAppManager.ts) 和 [ServiceControls、ServiceLogs](../src/components/app-store/ServiceControls.tsx)。

[公共安装流程](../helper/src/store/native.rs)处理上传包校验、暂存、版本切换和失败恢复。[公共服务管理](../helper/src/store/native.rs)检查单元归属和运行状态。[配置保存](../helper/src/store/native.rs)将草稿绑定到服务 ID、版本、运行状态和文件内容，校验后再次核对。已运行的服务应用配置时仅重启该服务，失败时尝试恢复原配置和附属文件。

## 专用界面

Xray 的可视化表单和 JSON 共用一份草稿。只对能完整往返转换的配置开放表单，复杂配置保留在 JSON 模式。校验在临时隔离环境中进行，应用时再次核对原配置、版本和服务状态。运行中的服务重启失败时，helper 尝试恢复原配置与证书副本。TLS 证书引用只允许来自服务器上的托管记录，证书私钥副本留在远端应用私有目录。证书续期后需在商店停止并重新启动 Xray 以更新副本。

是否对外监听和是否使用传输保护分别配置。`editor.warnings` 为编辑页和应用前的核对窗口提供非阻断提示，包括手写 JSON。`editor.logWarning` 可根据运行日志给出诊断。REALITY 私钥随服务端 JSON 保存，变更摘要只说明密钥是否更换。分享链接由当前入站的客户端参数在本机生成，只使用派生的公钥。临时分享地址不写入 JSON。

### Xray 能访问 HTTPS，但 SSH 连不上

新入站默认直连。StarSSH 不自动写入出站防火墙规则，也不自动放行私网。经 VLESS 访问私网或回环地址时，Xray 自身的默认策略仍可能拦截连接。省略 `settings` 或设置空数组都不等于放行。

1. 确认客户端使用的端口由 `star-ssh-xray.service` 监听。商店只管理这个实例。其他工具启动的 Xray 需另行核对服务、配置文件和日志。
2. 在「运行日志」核对失败时间和目标地址。`target blocked by a firewall rule` 或 `target blocked by a finalrule` 表示 Xray 记录到了出站拦截。仅有超时无法确定原因。
3. 在「路由规则」检查入站是否选择了阻断。使用自定义 JSON 时，沿 `routing.rules` 找到实际出站，按顺序核对 `outbounds[].settings` 中的规则，尤其是节点自身 IP、目标网段和 SSH 的实际 TCP 端口。允许 HTTPS 的 443 端口不代表允许 SSH 的 22 端口。
4. 确需访问时，在对应直连入站点「放行目标」，填写单个 IPv4 或 IPv6 地址和 TCP 端口，保存到草稿后核对并应用。该入站的**所有用户**共享这条例外，其他入站不变。移除目标后再次应用即可撤销。切换为阻断时例外暂停，切回直连后恢复。复杂手写配置请在 JSON 中自行核对和修改，StarSSH 不会替换为可视化模板。

商店的 Xray 26.11.9 使用 `finalRules`，26.12.22 支持 `firewall`，也可读取旧字段。两个字段同时存在时，26.12.22 优先使用 `firewall`，即使它是空数组。切换版本前请先检查这些规则。MCP 的 `store.config` 用出站上的 `hasFirewall` 标记发现的非空规则数组，不返回规则内容。标记不代表某条连接一定被拦截。

## 在一台服务器上管理 frp

在目标服务器的「应用商店」安装 frp。需要 root、运行中的 systemd 和 Linux amd64 或 arm64。一次安装包含两个独立服务，初始都停止，按需启用其中一个或两个。StarSSH 不会自动开放防火墙，也不会修改其他工具安装的 frp。

1. **服务端 frps**。确认通信端口和随机生成的 Token，按需在「更多设置」里填写 HTTP、HTTPS 入口或允许客户端使用的 TCP / UDP 端口范围。启动服务端后，将地址、通信端口和 Token 安全地交给客户端。
2. **客户端 frpc**。点击「配置连接」，手动填写上述三项，再新建隧道。本地地址从 frpc 所在机器访问。TCP 和 UDP 指定远端端口，HTTP 和 HTTPS 需要指向服务端的域名以及对应的入口端口。
3. **检查运行情况**。在相应标签页启动服务，按需打开开机启动。隧道列表中的「已启用」表示该规则已启用。通过「运行日志」查看登录和隧道注册结果，并从预期的访问端验证服务是否可达。

启用隧道可能将本地服务暴露给外部用户。请按需限制访问。修改运行中的配置会重启当前角色，影响该角色的所有隧道。保存前会运行对应程序的 `verify`，重启检查失败时尝试还原原配置。切换版本、卸载前需停止两端。卸载保留两份配置及其中的 Token。

frp 使用[独立管理界面](../src/components/app-store/apps/frp/FrpManager.tsx)和公共安装器。商店目录第 3 版起使用固定的 `fatedier/frp` 发布路径和两个架构的摘要。发布时先在独立仓库完成签名，再将已验签的 `catalog.signed.json` 更新到桌面端的 `seed.json`，确保离线目录也有入口。旧版签名目录仍可正常使用原有应用。

## 安装 Docker

在「应用商店 → Docker」或工作区的「Docker」打开同一页面。已有可访问的引擎直接进入管理页。只有确认「安装并启动」后才会添加软件源并安装软件包。

- **新服务器**　使用 root 登录运行 systemd 的 Debian 或 Ubuntu（amd64、arm64）。需要 APT、ca-certificates 和可访问的 [Docker 官方源](https://docs.docker.com/engine/install/)。选择版本会从服务器查询对应发行版的稳定版列表。安装时同时安装 Compose 和 Buildx，可关闭 Docker 开机自启。Docker 启动时会配置容器网络和[防火墙规则](https://docs.docker.com/engine/network/packet-filtering-firewalls/)。
- **数据和镜像**　留空保留已有配置。自定义时选择由 root 管理的空目录或新路径，镜像加速地址每行一个 HTTPS 站点。已有 `/etc/docker/daemon.json` 时不会覆盖它。更改 `data-root` 不会迁移已有数据，也不会更改 [containerd 的镜像和快照目录](https://docs.docker.com/engine/daemon/)。
- **已有环境**　已停止的本机 systemd 服务可手动启动。官方 APT 版 Engine 可在「编排」补装 Compose。其他发行方式请使用原安装渠道补装。权限不足时请切换到已授权的账号。遇到软件包冲突时请先核对原环境，StarSSH 不会自动删除冲突包。
- **中断或失败**　先点「重新检测」。APT 安装可能已经部分完成，软件源、配置和已安装的包可能保留。请按提示核对服务器状态后再重试。

## 接入 Docker Compose 应用

签名目录第 5 版起支持单容器 HTTP 服务。以 [StarSSH Sync](../backend/README.md) 为例，在[应用目录](https://github.com/qiweiff/star-ssh-appstore/blob/main/catalog.json)中添加唯一的 `compose-…` ID、名称、说明、适配器 `docker-compose` 和 `compose` 对象。对象声明镜像名、版本、跨平台摘要、容器端口、容器数据目录、固定环境变量和健康检查路径。镜像必须包含 `wget`。环境变量会公开，禁止放入凭据。客户端支持该模板后，接入相同类型的应用只需更新目录。

- **依赖检查**　[通用卡片](../src/components/app-store/compose/ComposeCard.tsx)根据 [dockerRequirement](../src/components/docker/engine.ts) 引导用户安装或启动 Docker、补装 Compose。部署需要 root 和当前服务器的默认本机 Docker 服务，查看状态不会自动安装依赖。
- **安装**　[桌面端](../src-tauri/src/app_store/compose.rs)从已验签目录按应用 ID 和目录版本读取模板。远端 [helper](../helper/src/store/compose.rs) 校验监听设置，按摘要拉取镜像，生成受限的 `compose.yaml`，再启动服务并等待容器内的健康检查。进度按阶段显示。
- **监听方式**　模板只声明容器端口。首次安装默认「仅本机」(`127.0.0.1`)，适合服务器上的 Nginx。选「所有网卡」会绑定 `0.0.0.0`，选「指定 IP」可以绑定服务器已有的 IPv4 或 IPv6 地址。请先确认访问范围，避免直接暴露 HTTP 服务。选「不映射端口」时不发布宿主机端口，同一 Docker 网络里的反向代理可使用管理页显示的 `app:容器端口`。
- **连接信息**　[Compose 管理页](../src/components/app-store/compose/ComposeManager.tsx)为所有应用商店中的 Compose 模板显示[连接信息](../src/components/app-store/compose/ComposeConnectionInfo.tsx)。可分别复制容器地址、Docker 网络名称和已配置的宿主机映射。选择「所有网卡」时，服务器本机可使用 `127.0.0.1`，其他设备要将 `0.0.0.0` 换成可访问的服务器 IP。新增同类模板即可复用，应用特有的操作放在通用地址下方。
- **修改监听**　在「管理 → 修改监听」调整地址和端口。应用沿用原镜像和数据卷，运行中的服务会短暂中断，已停止的服务保持停止。已有网站的反向代理目标需自行核对。重建失败会尝试恢复原设置。若操作中断，刷新后核对原地址和目标地址，再确认恢复。
- **管理**　每个应用在服务器上对应一个项目。编排位于远端数据目录下的 `star-ssh-apps/<id>`，持久数据位于 Docker 命名卷 `starssh-<id>_data`。迁移编排目录不会复制 Docker 卷。卸载会保留卷及归属记录，已有网站需单独处理。手动修改编排、替换容器或删除卷后先在 Docker 工作区核对，商店会拒绝覆盖异常资源。
- **删除数据卷**　先备份重要数据，再停止并卸载应用。回到「应用商店 → 全部应用」，找到标有「已保留数据」的应用，点「删除数据卷」。核对服务器、应用和卷名后点「下一步」，输入完整卷名，再点「永久删除」。此操作无法撤销。重装会创建空卷，卷外的数据库配置、密码和独立备份文件仍会保留。
- **数据卷缺失**　如果卷已从 Docker 中删除，确认服务器和 Docker 环境正确后，可点「清理记录」并输入完整卷名。此操作仅移除商店的保留记录。卷仍被容器使用、归属不符或应用已重装时，商店会拒绝删除。

首次发布该适配器时，按 frp 的顺序签发目录并更新桌面端的离线 `seed.json`。旧客户端继续使用能通过验证的缓存或内置目录。

## 管理数据库

在「应用商店」中选择 Redis、MySQL 或 PostgreSQL。每台服务器上每种数据库可安装一个实例，需使用 root 和 Docker Compose。首次安装会生成独立的随机管理员密码。程序只管理由该商店安装的实例。

1. **连接**　保留默认的「仅本机」，在「概览与连接」点击「开启 SSH 隧道」，将显示的本机地址填入数据库客户端。可以在「端口转发」中管理同一条规则。复制连接串会将密码写入剪贴板。选择「不映射端口」时只能从同一 Docker 网络连接。改动监听后请检查原转发规则。
2. **授权**　在 MySQL 的「数据库与账号」或 PostgreSQL 的「数据库与角色」新建数据库，点击「授权」后保存一次性显示的密码。每个库可授权一个专用账号。停用只阻止新登录，重新授权会生成新密码。PostgreSQL 管理的权限覆盖该库的 `public` 模式。列表只显示以小写字母开头、由小写字母、数字和下划线组成、长度不超过 22 的非系统库，排除 `pg_` 前缀。
3. **备份**　在「备份与恢复」立即备份，或设置每天的整点和保留份数。自动任务使用服务器时区和 `/etc/cron.d`，需确保 Cron 服务已启动并支持该目录。SQL 按列表中的库逐个备份。仅清理本次备份成功的库的旧自动副本。备份文件保存在编排目录的 `backups` 内，请另行下载到可信设备保存。
4. **恢复**　从该实例的服务器备份列表选择文件。MySQL 和 PostgreSQL 恢复到新库，请单独授权并核对数据。MySQL 恢复存储过程和触发器后，请检查定义者和跨库引用。定时事件以注释保存在备份末尾，核对后按需手动创建，避免任务在原库和新库重复运行。Redis 使用 RDB，恢复会先备份当前数据并检查快照，随后停机替换全部数据。异常关机可能丢失上次快照后的写入。
5. **调整配置**　表单和配置原文编辑相同的两项参数。应用时短暂重启，健康检查失败时尝试恢复原配置。Redis 可调整内存上限和快照间隔。MySQL 和 PostgreSQL 可调整连接数及缓冲区大小。
6. **迁移或重装**　先备份并下载，再停止、卸载。卸载保留数据卷、配置、凭据和备份，移除定时任务。重装沿用原镜像摘要，需重新开启定时备份。迁移服务器数据目录前要卸载数据库，因为 Docker 挂载使用固定路径。迁移目录不会移动 Docker 数据卷。

第 6 版签名目录引入数据库模板。将 `healthPath` 换成 `database`，保持 `environment` 为空对象。桌面端与远端 helper 根据[内置清单](../helper/store-databases.json)校验引擎、镜像和存储布局。容器以只读方式挂载由 helper 生成的 `runtime` 目录，父目录权限为 `0700`。数据库原生命令、健康检查、配置项和备份规则均在客户端及 helper 内实现，目录无权指定命令或挂载来源。

## 更新 Docker Compose 应用

在「应用商店」点「刷新」，或在应用管理页刷新。客户端会检查签名目录，服务器只在你确认更新后才会更换容器。支持更新的应用会显示「可更新」。打开「管理 → 更新」，核对当前版本和目标版本，备份重要数据后点「确认更新」。无需先卸载。StarSSH Sync 的目录版本由[正式发布流程](releasing.md#同步服务和-ghcr)跟进。

- **保留内容**　沿用受管项目、数据卷、默认网络、监听方式和端口。数据库保留凭据、参数和备份计划。发现容器手动接入了其他网络时会暂停操作，避免重建时断开这些连接。卸载后保留卷再重装也先使用原版本，再单独确认更新。
- **适用范围**　通用模板只允许版本号和摘要同时变化，镜像仓库、端口、数据路径、环境和健康检查必须一致。按数字比较版本，保留相同的镜像变体。数据库还必须在[支持的版本系列](../helper/store-databases.json)内。旧目录、同版换包和需要迁移数据布局的版本不能用于原地更新。
- **更新与回滚**　先确认本地有原镜像，再按已验签摘要查找或拉取目标平台镜像。下载失败不会停止服务。运行中的应用会短暂中断，新容器启动或健康检查失败时会自动尝试恢复原镜像和编排。已停止的应用保持停止，只检查容器创建结果，启动后再检查健康状态。**回滚不会撤销数据卷内的写入或格式迁移。**
- **恢复中断的操作**　先刷新，确认其他设备已停止更新。若显示「上次更新尚未完成」，检查 Docker 状态、原镜像和数据卷，点击「恢复原版本」。待恢复时会阻止其他修改。不要通过删除数据卷排障。

MCP 可用 `store.catalog` 的 `refresh: true` 更新本机已验签目录，再用目录版本和应用 ID 查询 `compose.status`。有 `updateTag` 时，`compose.upgrade` 使用当前的 `instance`、`binding`（传为 `previous`）、`tag`（传为 `fromTag`）以及 `running`（健康运行传 true，停止传 false）。中断后将最新状态中的 `pendingUpgrade` 原样传给 `compose.recoverUpgrade`。两种操作都需要桌面确认，调用方不能指定镜像或传入编排文件。

## 特殊安装包

Nginx 保留独立的来源选择界面，使用同一个 `InstallDialog` 和 `app_store_install` 命令。内置包和已验签的本地包走 `Ready`。有独立校验方式的下载包走 `Remote`，可在校验回调里为额外步骤提供名称和可选百分比。RPM 和 APK 由服务器上的 helper 验签。

[安装器](../src-tauri/src/app_store/install.rs) 统一处理 SSH 会话、SFTP 上传和失败清理。下载、上传分别按实际传输字节计算百分比。没有总长度的下载以及耗时未知的阶段使用动态进度条。

## 回归测试

- [前端测试](../src/components/app-store/CatalogInstaller.test.tsx) 用虚拟应用覆盖确认安装、收起弹窗和刷新，同时测试 Xray 草稿、分享和自定义配置保护。运行 `npm test -- src/components/app-store src/components/InstallProgress.test.tsx`。
- 在 Linux 上运行 `cargo test --locked --manifest-path helper/Cargo.toml`，覆盖单文件安装、证书隔离、草稿冲突和重启失败回滚。
- 按 [VLESS 回环测试](../helper/tests/xray_vless.py) 文件开头的说明在无外部网络的容器中分别运行两个商店版本，核对默认行为和按入站、地址与端口放行的范围。
- 在独立的一次性 Docker-in-Docker 环境中运行 [数据库集成测试](../helper/tests/store_dind.py)，可用 `--catalog` 指定已审查的目录。覆盖数据读写、授权、备份恢复、数据卷清理及保留数据重装，详见[隔离要求](helper-rust.md)。
- 在 `src-tauri` 运行 `cargo test --locked --lib app_store::`，用本机 HTTP 服务验证下载、缓存和校验失败。
- 如需实测从 GitHub 下载，在测试进程中设置 `STARSSH_STORE_TEST_DOWNLOAD=1` 并运行 `cargo test --locked --lib -- --ignored app_store::smoke::signed_package_cache`。测试会验证本地签名目录指定的 Xray-core 安装包并复用临时缓存，不运行安装包。
- 如有隔离的 OpenSSH `sftp-server`，将 `STAR_SSH_TEST_POSIX_SFTP_SERVER` 指向它的可执行文件，运行 `cargo test --locked --lib -- --include-ignored app_store::install::` 验证上传和失败清理。
