# 为应用商店接入新应用

普通应用可以参考 Xray-core。接入后，安装和切换版本共用确认弹窗、卡片进度、失败重试与状态刷新。用户收起弹窗后仍能在卡片上查看进度。

## 接入普通应用

1. 在 [catalog.rs](../src-tauri/src/app_store/catalog.rs) 的 `APPS` 登记应用 ID 和适配器。在 `Catalog::source` 按版本和架构拼出可信下载地址。同步更新独立应用仓库的签名目录和客户端的 [seed.json](../src-tauri/src/app_store/seed.json)，递增目录版本号。校验时会逐项核对应用数量、顺序、ID 和适配器，只改 `APPS` 会导致内置目录失效。客户端复用缓存时也会重新校验安装包摘要。
2. 在 [adapters.rs](../src-tauri/src/app_store/adapters.rs) 增加安装请求。普通应用用 `catalog::package` 选择安装包，在 `prepare` 里复核目录版本、服务器架构和安装目标，返回上传路径、helper 命令与超时。命令和路径由适配器决定，命令参数按需转义。涉及新 helper 行为时遵循 [helper 变更说明](../AGENTS.md#helper-变更)。
3. 在 [store.ts](../src/components/app-store/store.ts) 的 `CatalogAppId` 增加 ID，在 [AppStorePanel.tsx](../src/components/app-store/AppStorePanel.tsx) 接入状态读取、刷新和卡片信息。应用专属的配置、日志与启停按钮放在 `controls` 里。[CatalogInstaller](../src/components/app-store/CatalogInstaller.tsx) 自动提供安装入口和进度显示。

## 特殊安装包

Nginx 保留独立的来源选择界面，使用同一个 `InstallDialog` 和 `app_store_install` 命令。内置包和已验签的本地包走 `Ready`。有独立校验方式的下载包走 `Remote`，可在校验回调里为额外步骤提供名称和可选百分比。RPM 和 APK 由服务器上的 helper 验签。

[安装器](../src-tauri/src/app_store/install.rs) 统一处理 SSH 会话、SFTP 上传和失败清理。下载、上传分别按实际传输字节计算百分比。没有总长度的下载以及耗时未知的阶段使用动态进度条。

## 回归测试

- [前端测试](../src/components/app-store/CatalogInstaller.test.tsx) 用虚拟应用覆盖确认安装、收起弹窗和刷新。运行 `npm test -- src/components/app-store src/components/InstallProgress.test.tsx`。
- 在 `src-tauri` 运行 `cargo test --locked --lib app_store::`，用本机 HTTP 服务验证下载、缓存和校验失败。
- 如需实测从 GitHub 下载，在测试进程中设置 `STARSSH_STORE_TEST_DOWNLOAD=1` 并运行 `cargo test --locked --lib -- --ignored app_store::smoke::signed_package_cache`。测试会验证本地签名目录指定的 Xray-core 安装包并复用临时缓存，不运行安装包。
- 如有隔离的 OpenSSH `sftp-server`，将 `STAR_SSH_TEST_POSIX_SFTP_SERVER` 指向它的可执行文件，运行 `cargo test --locked --lib -- --include-ignored app_store::install::` 验证上传和失败清理。
