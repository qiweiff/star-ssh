# 配置同步跨版本验收

从 StarSSH 仓库根目录运行。需要 Rust 工具链和本机可执行的同步服务端。测试借用桌面端的 [密文封装](../../../src-tauri/src/config_sync/crypto.rs)，使用与 [账号模块](../../../src-tauri/src/config_sync/account.rs) 一致的 OPAQUE 客户端参数。请保留目录结构。

## 运行

把路径替换为待测二进制。只传 `--server` 时，所有重启都使用同一版本。

```sh
cargo run --locked --manifest-path backend/tests/interop/Cargo.toml -- --server ./star-ssh-sync
```

用已发布的旧服务端检查升级和回滚。Windows 可直接传入两个 `.exe` 文件的路径。

```sh
cargo run --locked --manifest-path backend/tests/interop/Cargo.toml -- --server ./star-ssh-sync --previous ./go-sync --full
```

`--full` 额外验证 64 MiB 和多一个字节的请求体边界，以及 1 MiB 配置的加密往返。省略它可以降低内存开销。性能对比使用同一测试客户端的 `sync-bench` 入口，见 [bench](../../bench/)。

每次测试在临时目录生成主密钥和数据库，使用随机的 IPv4 回环端口。测试不会接受服务地址或真实账号。它取消继承同步主密钥和日志路径，关闭 HTTP 代理和重定向，丢弃子进程输出。结束时回收进程和临时目录。任一检查失败会以非零状态退出。

## 核对范围

1. 旧版创建账号、开启双重验证、写入加密配置，保留登录会话和未完成的登录票据。
2. 新版复用数据库和主密钥，继续原会话，拒绝旧进程的临时票据。验证令牌刷新、验证码和恢复码的一次性、改密、会话撤销、用户隔离、并发写入、重复提交和最近五个版本的还原边界。
3. 回到旧版，验证新密码、新账号、两边的配置、双重验证和会话，再提交一次变更。
4. 再次升级，读取回滚期间的变更并退出登录。传入 `--previous` 时还会用新版新建另一份数据库，确认旧版能登录、读写新账号的配置，且新版能读回这些变更。

测试覆盖 `/health`、CORS、旧版 `/v2` 升级提示和全部 15 个 `/v3` 接口。

| 功能 | 路径 |
| --- | --- |
| 注册与登录 | `register/start`、`register/finish`、`login/start`、`login/finish` |
| 会话 | `refresh`、`logout` |
| 双重验证 | `factor/setup`、`factor/enable`、`factor/disable` |
| 密码 | `password/start`、`password/finish` |
| 数据与历史 | `pull`、`push`、`history`、`version` |
