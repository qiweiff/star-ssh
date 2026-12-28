# 为应用商店接入新应用

先根据程序的安装和运行方式选择接入办法。安装确认、传输进度、失败重试和状态刷新由商店统一处理，用户收起弹窗后仍能在卡片上查看进度。

| 应用形态 | 需要改动的位置 | 用户能做什么 |
| --- | --- | --- |
| 单文件 Linux 工具 | [独立应用仓库](https://github.com/qiweiff/star-ssh-appstore) 的签名目录 | 安装、切换版本、复制路径、卸载 |
| 需要系统服务的应用 | 原生适配器和[前端注册表](../src/components/app-store/registry.ts) | 服务状态、启停、开机启动、日志、JSON 配置，可附加专用标签页 |
| 已有工作区的应用 | 注册表中的工作区入口，例如 Nginx | 继续使用原有的管理面板 |

## 单文件工具

上游须在 GitHub Release 的 `v主.次.修订` 标签下提供 `仓库名-linux-amd64` 和 `仓库名-linux-arm64` 两份独立的 ELF 可执行文件，每份不超过 64 MiB。复核上游、许可证、架构和 SHA-256 后，在目录的 Nginx 和 Xray 条目后追加一个 `linux-binary` 条目并递增目录版本。客户端支持该适配器后，增加同类应用只需发布目录。

[目录验证](../src-tauri/src/app_store/catalog.rs)限定 ID、仓库名、版本和下载地址格式。[工具安装器](../helper/app_store_binary.go)在目标机再次核对摘要和 ELF 架构，然后切换远端数据目录下的 `star-ssh-apps/<id>/active`。文件仅 root 可用。安装时不会运行程序、注册系统服务或修改 PATH。保留已有应用 ID 以便用户继续管理已装版本。

## 服务与专用界面

1. 在[目录](../src-tauri/src/app_store/catalog.rs)和独立仓库同步登记新服务适配器及固定下载规则。保留内置目录和缓存的验签路径。目录不得提供可执行脚本、命令、安装路径或前端代码。
2. 复用[安装器的 Catalog 请求](../src-tauri/src/app_store/adapters.rs)。在 [helper](../helper/app_store.go) 中按应用 ID 分派允许的操作。实现状态、安装与卸载、启停、开机启动、日志和配置读写。按 [helper 变更说明](../AGENTS.md#helper-变更) 更新协议版本并构建。
3. 在 [store.ts](../src/components/app-store/store.ts) 增加服务 ID，在 [registry.ts](../src/components/app-store/registry.ts) 登记服务的展示信息和安装说明。[AppManager](../src/components/app-store/AppManager.tsx) 提供通用管理页面。有专用需求时，再按应用提供 `editor` 的标签页、组件和变更摘要，参考 [Xray 编辑器](../src/components/app-store/apps/xray/XrayEditor.tsx)。

Xray 的可视化表单和 JSON 共用一份草稿。只对能完整往返转换的配置开放表单，复杂配置保留在 JSON 模式。校验在临时隔离环境中进行，应用时再次核对原配置、版本和服务状态。运行中的服务重启失败时，helper 尝试恢复原配置与证书副本。TLS 证书引用只允许来自服务器上的托管记录，证书私钥副本留在远端应用私有目录。证书续期后需在商店停止并重新启动 Xray 以更新副本。

是否对外监听和是否使用传输保护分别配置。`editor.warnings` 可以为应用前的核对窗口提供非阻断提示，包括手写 JSON。REALITY 私钥随服务端 JSON 保存，变更摘要只说明密钥是否更换。分享链接由当前入站的客户端参数在本机生成，只使用派生的公钥。临时分享地址不写入 JSON。

## 特殊安装包

Nginx 保留独立的来源选择界面，使用同一个 `InstallDialog` 和 `app_store_install` 命令。内置包和已验签的本地包走 `Ready`。有独立校验方式的下载包走 `Remote`，可在校验回调里为额外步骤提供名称和可选百分比。RPM 和 APK 由服务器上的 helper 验签。

[安装器](../src-tauri/src/app_store/install.rs) 统一处理 SSH 会话、SFTP 上传和失败清理。下载、上传分别按实际传输字节计算百分比。没有总长度的下载以及耗时未知的阶段使用动态进度条。

## 回归测试

- [前端测试](../src/components/app-store/CatalogInstaller.test.tsx) 用虚拟应用覆盖确认安装、收起弹窗和刷新，同时测试 Xray 草稿、分享和自定义配置保护。运行 `npm test -- src/components/app-store src/components/InstallProgress.test.tsx`。
- 在 Linux 上运行 `go -C helper test -mod=readonly ./...`，覆盖单文件安装、证书隔离、草稿冲突和重启失败回滚。
- 在 `src-tauri` 运行 `cargo test --locked --lib app_store::`，用本机 HTTP 服务验证下载、缓存和校验失败。
- 如需实测从 GitHub 下载，在测试进程中设置 `STARSSH_STORE_TEST_DOWNLOAD=1` 并运行 `cargo test --locked --lib -- --ignored app_store::smoke::signed_package_cache`。测试会验证本地签名目录指定的 Xray-core 安装包并复用临时缓存，不运行安装包。
- 如有隔离的 OpenSSH `sftp-server`，将 `STAR_SSH_TEST_POSIX_SFTP_SERVER` 指向它的可执行文件，运行 `cargo test --locked --lib -- --include-ignored app_store::install::` 验证上传和失败清理。
