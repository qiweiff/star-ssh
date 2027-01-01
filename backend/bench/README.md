# 配置同步服务性能对照

基准程序和 [互通测试](../tests/interop/) 共用客户端。它只接受本地可执行文件。每次启动服务都创建全新的数据目录、主密钥和 SQLite 数据库，客户端使用临时账号、随机密码和随机数据密钥。服务只绑定容器内的回环地址，容器禁用网络，退出后自动回收匿名数据卷。标准输出只包含环境、二进制摘要和计时或资源数据。

要复核已保存的 [6 轮 amd64 原始样本](../../docs/benchmarks/sync-rust-amd64.jsonl)，在仓库根目录运行 `python3 backend/bench/report.py docs/benchmarks/sync-rust-amd64.jsonl` 即可。该组数据使用 `python@sha256:c755b9da2bbf247d2ee0b9ea65436657f28b6e16fe086a8f5a3db99eea1d46de`。

## 复测步骤

在空闲的 Linux amd64 机器上运行，需有逻辑 CPU 0–3、Docker、Python 3、Rust stable、C 工具链。准备相同架构的两份 Linux 发布构建，分别使用原 Go 版和当前 Rust 版的正式打包参数。可以直接解压发布的同步服务压缩包。使用仓库根目录作为工作目录。

```sh
cargo build --release --locked --manifest-path backend/tests/interop/Cargo.toml --bin sync-bench
driver=backend/tests/interop/target/release/sync-bench

# 只传一个服务程序时，先跑一轮流程验证。
bash backend/bench/run.sh "$driver" /path/to/go-sync > smoke.jsonl
python3 backend/bench/report.py smoke.jsonl

# 两个服务程序必须按 Go、Rust 顺序传入。
bash backend/bench/run.sh "$driver" /path/to/go-sync /path/to/rust-sync > comparison.jsonl
python3 backend/bench/report.py comparison.jsonl
```

对照基线使用 [v0.2.32](https://github.com/qiweiff/star-ssh/releases/tag/v0.2.32) 的 `star-ssh-sync-linux-amd64.tar.gz`。将下载的压缩包与 `SHA256SUMS` 放在单独的临时目录后，可在该目录中提取旧版程序。新版使用仓库根目录的 [打包脚本](../../scripts/package-sync.sh) 产出的 amd64 静态程序。

```sh
grep '  star-ssh-sync-linux-amd64.tar.gz$' SHA256SUMS | sha256sum -c - &&
tar -xOzf star-ssh-sync-linux-amd64.tar.gz star-ssh-sync > go-sync &&
chmod +x go-sync
```

指定 `CARGO_TARGET_DIR` 时调整 `driver` 路径。默认容器镜像为 `python:3.13-trixie`，可通过 `STAR_SSH_BENCH_IMAGE` 指定带摘要的同一镜像。程序和客户端在容器内复制到 tmpfs，数据库在 Docker 匿名卷上。容器内存上限为 1 GiB，服务固定在逻辑 CPU 0、1，客户端固定在 2、3。多个 vCPU 可能共享物理核心。宿主调度、卷的文件系统及写缓存会影响绝对数值。

## 计时和校验

进行 6 轮配对，每轮两版各运行一次，依次交替首发顺序。JSONL 首行为环境信息，其余各行记录一个场景的一轮原始样本。每轮报告中位数和按最近秩计算的 P95，汇总对每个指标分别取 6 轮中位数。小样本场景的单轮 P95 可能等于最大值。

| 场景 | 每轮每版计时次数 | 范围 |
| --- | ---: | --- |
| startup | 7 | 先预热启动 1 次。计入客户端初始化、选择临时端口、启动脚本和 taskset、服务初始化，直到首个有效的 /health 和数据文件检查完成。请求失败后等待 200 µs 再试 |
| idle | 1 | 单独启动一个进程，成功响应健康检查后空闲 2 秒。后续场景共用此进程 |
| health | 1000 | HTTP 长连接，先预热 32 次 |
| register、login | 各 12 | 先用额外账号预热，正式样本来自 12 个新账号。每次计完整 OPAQUE 两步交互、客户端 Argon2 和密钥封装或解封。分别验证会话和账户身份 |
| refresh | 64 | 同一会话轮换访问令牌，逐次检查令牌变化 |
| push_100、push_1 | 20、80 | 每种大小先写入 1 批预热。用不同批号连续更新，逐次验证版本递增。每条 1024 字节 JSON 明文，按桌面端方式预先加密 |
| pull_clean、pull_delta、pull_full | 500、300、80 | 无更新、1 条更新、全量 100 条。各预热 1 次，逐条核对密文和版本 |
| version、history | 80、300 | 查询上一个版本的 100 条配置并核对内容，版本查询预热 1 次。核对历史中最近 5 个版本的顺序和时间戳字段 |
| mixed_4 | 800 | 4 个用户在独立工作线程上共享客户端连接池。各用户先拉取一次，再同时开始，每线程顺序完成 20 组写入 1 条、增量拉取 1 次、无变更拉取 8 次。吞吐量按所有请求数除以并发阶段总时长计算 |

计时使用单调时钟，包含回环 HTTP、JSON 编解码和响应核对。同步数据的加密准备在请求计时外。每个场景另采集服务进程的 CPU 时钟差值，统计服务全部线程，排除客户端 CPU。启动阶段使用各次进程从启动至就绪的累计 CPU 时间。空闲和最终 RSS 读取 `smaps_rollup`，峰值使用服务进程的 `VmHWM`。该字段为内核近似统计。二进制大小指未经压缩的文件字节数。

这组结果用于比较匹配的本地工作负载。未包含真实网络往返、TLS 反代、桌面渲染、长期运行或大量用户的容量测试。空闲仅采样 2 秒，不宜据此推算全天资源消耗。
