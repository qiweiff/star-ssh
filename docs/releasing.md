# StarSSH 版本发布

| 操作 | GitHub 上的结果 |
| --- | --- |
| 推送至 `main`、提交 Pull Request 或手动运行 [CI](../.github/workflows/ci.yml) | 类型检查、前端测试和构建、Go 测试、Rust 与集成测试 |
| 手动运行 [Release](../.github/workflows/release.yml) | 完整检查和双平台打包，安装包作为临时 Actions 产物保存 3 天，不创建标签或 Release |
| 推送符合规则的版本标签 | 检查和打包成功后，发布两个安装包、`SHA256SUMS` 和自动生成的更新说明 |

## 版本号

应用使用三段数字版本。更新 [package.json](../package.json)、[tauri.conf.json](../src-tauri/tauri.conf.json) 和 [Cargo.toml](../src-tauri/Cargo.toml) 后同步更新 npm、Cargo 锁文件。helper 的 schema 只随协议或行为变化更新。

在仓库根目录运行 `node scripts/check-release.mjs` 可查看当前正式标签。可选参数用于检查计划中的标签，例如 `node scripts/check-release.mjs v0.1.0-beta.1`。这些命令仅在本地核对版本。

- 正式标签为 `v主版本.次版本.修订号`，例如 `v0.1.0`。
- 预发布追加 `-alpha.N`、`-beta.N` 或 `-rc.N`，序号从 1 开始。发布页标记为预发布，附件名含完整版本。安装包内部沿用三段数字版本，测试同一版本的不同预发布包时要同时核对文件名和校验值。

## 打包与发布

1. 确认目标提交的 CI 已通过。需要预演时，在 Actions 中选择 **Release → Run workflow**。公开仓库的临时产物也可能被其他用户下载，演练时只使用适合公开的源码和资源。
2. 工作流在 Linux 上使用 Docker Buildx 和 QEMU 从[固定来源](../scripts/nginx/sources.txt)构建 amd64 和 arm64 的 Nginx，随后运行带 Nginx 的 helper 测试。两个打包任务复用相同的资源和哈希清单。中间资源保留 1 天。
3. Windows 生成 x64 NSIS 安装程序，Ubuntu 通过 [22.04 容器](../scripts/ubuntu/Dockerfile)生成 amd64 的 Debian 包。二者都包含 helper、Nginx 和第三方声明。可按[本地打包说明](../CONTRIBUTING.md#本地打包)复现。
4. 决定公开发布时，将版本标签推送到已审查的提交。只有标签触发的发布任务持有仓库内容写权限。它检查两个安装包、计算 SHA-256、核对远端标签指向，再用 [GitHub CLI](https://cli.github.com/manual/gh_release_create) 创建 Release。
5. 发布后从 [Releases](https://github.com/qiweiff/star-ssh/releases) 下载两个包和 `SHA256SUMS`，在同一目录运行 `sha256sum --check SHA256SUMS`，确认两个文件都显示 `OK`。校验清单用于检查下载内容，当前流程未配置代码签名。

如果任务失败，先查看对应任务日志。修复源码后使用新版本或新的预发布序号，避免重新指向已公开的标签。
