# 远端 Helper 的构建与验证

StarSSH 通过 SSH 按需调用 Linux 上的 `star-ssh-helper`。桌面端和 Helper 使用 Rust，配置同步服务仍由 [backend](../backend/) 单独构建。在目标服务器上无需安装 Rust、Go 或 Zig。程序管理、集群、证书续期和应用仍按各自的服务和计划任务运行。

## 兼容范围

- 保持原路径 `/var/lib/star-ssh/star-ssh-helper`、子命令、标准输入输出和 JSON 字段。版本响应中的 `goos`、`goarch` 是已发布的字段名。
- 协议版本由 129 升至 130。应用版本从根目录的 `package.json` 获取。升级桌面端后，使用旧协议的服务器在下次准备 Helper 时更新。旧客户端发现更高协议版本时会禁用 Helper，不会主动降级。
- 继续使用 [data-layout.json](../helper/data-layout.json)、[store-apps.json](../helper/store-apps.json) 和 [store-databases.json](../helper/store-databases.json)。切换实现无需重新安装现有服务或重新初始化数据库。
- 迁移包含网站、证书或 Nginx 的目录时，桌面端向 Helper 传入原目录和目标目录。只有两个路径核对成功、目标条目齐全、当前指针仍指向目标目录，且原本运行的 Nginx 已恢复，才会清理原目录。未完成的副本带有 `.star-ssh-migration-pending` 标记，不能直接作为现有目录使用。迁移前请先备份，并避开定时续期、签发或其他设备写入的时段。复制过程没有跨设备写锁。自行编写的脚本、外部应用中引用的绝对路径仍需单独核对。

若在切换目录时断电或 SSH 断开，请核对 `/var/lib/star-ssh/_data_location.json` 指向的目录、原始文件、备份和 Nginx 状态。指针可能已经切换，不能假定已自动回滚。

## 构建

Linux 或 Windows 的 WSL 中需要 Rust stable、C 工具链、Perl、Make 和 Zig 0.14.1。运行本机测试还需要 pkg-config、OpenSSL 开发包。在仓库根目录执行以下命令。Windows 上安装 Linux 工具链后，可直接在 PowerShell 运行 `npm run build:helper`，该命令会调用 WSL。

```sh
rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl
# 如果尚未安装 Zig，可以装到脚本可自动发现的用户目录。
python3 -m pip install --target "$HOME/.local/share/starssh-zig" ziglang==0.14.1
npm run build:helper
```

Windows 从 PowerShell 调用时可在 WSL 的登录环境设置 `ZIG`。两种架构均使用 musl、静态 OpenSSL 和 Rust 自带的链接器。首次构建需编译 C 依赖，后续按 Cargo 缓存增量构建。产物写入 `src-tauri/resources/star-ssh-helper-linux-{amd64,arm64}`。CI 在 Linux 上构建一次，Windows 和 Ubuntu 打包任务下载同一份产物。仅打包阶段设置 `STAR_SSH_PREBUILT_HELPER=1`，脚本会核对 ELF 类型、架构、应用版本、协议版本和两个文件的 SHA-256。

## 回归检查

在 Linux 或 WSL 的仓库根目录运行。除 Cargo 检查外，下列脚本需要 Docker，且只把用到的程序和测试目录只读挂入容器。Nginx 测试使用临时 CA，所有订单都在回环地址完成。

```sh
cargo fmt --manifest-path helper/Cargo.toml --check
cargo clippy --locked --manifest-path helper/Cargo.toml --all-targets -- -D warnings
cargo test --locked --manifest-path helper/Cargo.toml
bin="$PWD/src-tauri/resources/star-ssh-helper-linux-amd64"
bash helper/tests/core.sh "$bin"
bash helper/tests/nginx.sh "$bin" "$PWD/src-tauri/resources/nginx-linux-amd64"
docker run --rm --network none --read-only --tmpfs /tmp:exec \
  -v "$bin:/helper:ro" -v "$PWD/helper/tests:/tests:ro" \
  python:3.13-trixie python3 /tests/store_native.py /helper
```

| 用例 | 验证内容 | 隔离方式 |
| --- | --- | --- |
| [core.sh](../helper/tests/core.sh) | 系统信息、概览、真实监听端口、信号、程序配置、服务启停、运行日志、权限和软链接 | 真实子进程，模拟 OpenRC 命令。第二个参数可传入旧版程序 |
| [nginx.sh](../helper/tests/nginx.sh) | Nginx 安装、端口占用、网站、上游、HTTP-01、账户、CSR、重试、续期、信任库和路径迁移 | 真实 Nginx 和临时签发服务，模拟系统信任库刷新 |
| [cluster_pair.py](../helper/tests/cluster_pair.py) | 双节点配对、成员和授权、证书同步和修复、撤销、混合版本 | 隔离网络中的两个 OpenSSH 实例。用 `--legacy` 指定旧版程序 |
| [docker_engine.py](../helper/tests/docker_engine.py) | 安装源、签名、版本、冲突、配置保留 | 本地 HTTPS 仓库，使用替身模拟 APT、systemd 和 Docker |
| [store_native.py](../helper/tests/store_native.py) | 原生应用安装、服务、配置验证、TLS、版本切换和失败回滚 | 在 chroot 中模拟 systemd 和应用校验 |
| [store_live.py](../helper/tests/store_live.py) | 实际运行 Xray、frps、frpc，测试版本切换、流量、回滚与重装 | 使用本地已签名目录中的发行包、模拟服务管理器和日志收集 |
| [docker_dind.py](../helper/tests/docker_dind.py) | 容器、镜像、网络、卷、用量和 Compose 操作 | 独立 Docker 守护进程 |
| [website_dind.py](../helper/tests/website_dind.py) | 发现容器端口、反代实际 HTTP 请求、撤下失效后端、重建容器后更新地址 | 独立 Alpine Docker 守护进程、真实 Nginx、模拟 OpenRC |
| [store_dind.py](../helper/tests/store_dind.py) | Sync、Redis、MySQL、PostgreSQL 安装及监听变更，数据库授权、备份恢复、保留数据重装和二次确认删除。另在全新环境用 `--sync-upgrade` 验证运行中和已停止的升级、故障回滚、中断恢复和拒绝降级 | 真实镜像和数据库 |

集群和引擎脚本分别需要包含 OpenSSH 服务端、OpenSSL、Python 3、GnuPG 等工具的测试镜像。命令和镜像选项见各脚本文件头。

**禁止在业务服务器或共享 Docker 守护进程上运行 DinD 用例。** 测试会创建、卸载和删除服务、数据卷及计划任务，并执行资源清理。只在空白的一次性 Docker-in-Docker 测试容器中执行，不挂载宿主机目录或 Docker 套接字。容器内须有 Python 3、Docker CLI、Compose、Cron 和待测试的镜像。将程序和脚本复制到测试容器后，在容器内执行以下命令，结束后销毁该测试容器。

```sh
export STARSSH_DISPOSABLE_DIND=1
python3 /store_dind.py /star-ssh-helper redis mysql postgres sync
python3 /docker_dind.py /star-ssh-helper
python3 /website_dind.py /star-ssh-helper /nginx
```

## 迁移验证记录

基线为 v0.2.31（`ec9a9ed`）的 Go Helper。对照用的 Linux amd64 程序直接取自该版 Windows 客户端。新旧程序的测试使用独立目录、临时凭据和隔离容器，没有升级实际业务服务器。

| 范围 | 在本机验证的内容 |
| --- | --- |
| Helper | 74 项 Rust 单元测试和 1 项并发条件写入测试。格式检查和严格 Clippy 检查通过 |
| 桌面与同步 | 桌面默认 188 项通过。另跑 Windows OpenSSH 密钥、带空格的私钥路径、双设备对接本地 Go 同步服务 3 项。前端类型、单元测试及同步后端测试通过 |
| Nginx 与证书 | 107 次 CLI 调用。实测 HTTP/HTTPS、端口冲突、账户脱敏、本地 ACME 断线恢复、续期、目录迁移及回滚。隔离网络内使用测试 CA，DNS 服务商用本地响应验证 |
| 应用商店 | 用本地发行包执行 Xray 双版本和 frp 两端，实测 TCP、UDP、HTTP、HTTPS。真实 Compose 容器覆盖 Sync、Redis、MySQL、PostgreSQL。三种数据库在 Go 和 Rust 上分别测试初始化、改密、备份恢复、保留数据重装和删除确认，MySQL 和 PostgreSQL 另测账号授权 |
| Docker | 独立守护进程内实测 27 个子命令，另测容器停止、换 IP 重建后 Nginx 反代恢复。引擎安装流程使用本地 HTTPS 仓库和模拟 APT、systemd |
| 集群 | 隔离 OpenSSH 双节点互连，覆盖新旧程序分别作为主节点、原地升级、权限、证书分发及修复。纯 Rust 集群另测委托签发、丢失最终响应后恢复和续期 |

上述记录覆盖迁移期间的候选构建。各模块测试的数量口径不同。ARM64 在模拟器中检查版本和详细概览，完整集成测试和性能测量使用 amd64。未对公网 CA 下单、未修改真实 DNS 记录，也未在实际开机环境验证各发行版的服务自启。桌面端需要额外 SFTP 服务端、专用部署主机或公网下载的 6 项可选用例未运行。

Xray 的 HTTP 入站配合 TLS、普通 dokodemo-door 转发及 frp 的 HTTPS 隧道均通过。额外试验的 dokodemo-door 加 TLS 转发本地 HTTP 服务出现 `SSL WRONG_VERSION_NUMBER`。直接启动 Xray 26.11.9 和 26.12.22 也能复现，未计入通过项。

## 性能复测

在空闲的 amd64 Linux 主机上使用同一版本的两个发行构建。可从 v0.2.31 的已发布客户端提取原始程序，或在单独的 v0.2.31 工作树中按该版本流程重建。不要用调试产物比较。

```sh
bash helper/tests/benchmark.sh /path/to/go-helper src-tauri/resources/star-ssh-helper-linux-amd64
```

容器限制为 1 个 CPU、512 MiB，禁用网络，以普通用户在内存文件系统中启动。每个场景先解析 JSON，再预热 3 轮，随后交替执行 31 对样本。每次启动一个新进程，计入本地启动和命令执行时间。用 `CLOCK_MONOTONIC` 计时，`wait4` 采集 CPU 时间和峰值 RSS。表中的 P95 取 31 个样本从小到大排列后的第 30 项。进程列表保留约 300 ms 的 CPU 采样窗口。

除最后一项写入 100 条静态站点记录外，所有状态查询均使用空数据目录。Xray 状态查询覆盖普通用户无管理权限时的返回。最后一项还会核对两版读取到的全部站点名称与修订值。这些测试不包含桌面渲染、SSH 往返、首次上传、镜像下载或远端服务长期运行开销，不能外推为大型生产环境的吞吐量。

## 实测结果

在 Intel i5-11400F 的 WSL2 上运行 Ubuntu 22.04 测试容器。Rust 构建使用 rustc 1.98.1 和 Zig 0.14.1。两版各测 3 轮，每项共 93 个计时样本。下表按 Go → Rust 排列，分别取三轮中位数、P95、CPU 时间中位数、峰值 RSS 中位数各自的中位数。降幅用未舍入数值计算。[每轮结果和文件校验值](benchmarks/helper-rust-amd64.txt)

| 命令 | 耗时中位数 ms | 耗时降幅 | 耗时 P95 ms | CPU 时间 ms | 峰值 RSS MiB | RSS 降幅 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 版本查询 | 30.93 → 5.17 | 83.3% | 85.06 → 32.88 | 13.79 → 2.58 | 8.38 → 3.50 | 58.2% |
| 系统信息 | 33.56 → 11.85 | 64.7% | 65.82 → 34.12 | 19.17 → 6.38 | 9.00 → 4.88 | 45.8% |
| 概览 | 26.88 → 7.58 | 71.8% | 54.27 → 31.32 | 14.58 → 3.86 | 8.50 → 4.63 | 45.6% |
| 详细概览 | 37.37 → 14.96 | 60.0% | 85.42 → 41.85 | 17.54 → 6.14 | 8.63 → 4.75 | 44.9% |
| 进程列表 | 363.65 → 328.70 | 9.6% | 420.67 → 357.62 | 28.05 → 13.47 | 9.00 → 4.63 | 48.6% |
| 程序列表 | 17.29 → 2.90 | 83.2% | 39.44 → 17.80 | 12.21 → 2.37 | 8.38 → 3.63 | 56.7% |
| Nginx 状态 | 16.23 → 4.03 | 75.2% | 37.85 → 10.17 | 9.65 → 2.77 | 8.50 → 4.25 | 50.0% |
| 证书列表 | 14.25 → 3.25 | 77.2% | 44.99 → 11.35 | 9.28 → 2.33 | 8.63 → 3.63 | 58.0% |
| 网站列表（空） | 25.25 → 4.25 | 83.2% | 55.04 → 15.03 | 12.24 → 2.40 | 8.63 → 3.75 | 56.5% |
| Xray 状态 | 24.32 → 4.90 | 79.8% | 53.03 → 34.48 | 12.71 → 2.52 | 8.38 → 3.88 | 53.7% |
| 网站列表（100 条） | 32.71 → 23.20 | 29.1% | 73.40 → 48.22 | 20.61 → 15.78 | 9.25 → 4.75 | 48.6% |

短命令受益较大。进程列表为计算 CPU 占用而保留了采样等待，实际耗时降幅为 9.6%。宿主机的调度会影响绝对耗时。例如概览查询三轮中位数在 Go 版为 25.4–40.6 ms，在 Rust 版为 6.9–13.8 ms。建议在目标机器上复测后再估算界面响应时间。

静态 amd64 文件由 9,666,722 字节增至 12,617,904 字节（9.22 → 12.03 MiB，增加 30.5%），会增加首次安装和更新的传输量。Rust arm64 文件为 10,320,656 字节（9.84 MiB）。两种架构均已用 `readelf` 检查，没有动态解释器或运行时共享库依赖。
