# StarSSH 服务器端占用实测

[首页](../README.md) · [English summary](#english-summary) · [Rust 版实测数据](benchmarks/helper-rust-amd64.txt)

## v0.2.32 的远端 Helper

只使用 SSH 和 SFTP 时可以关闭 Helper。启用后，桌面端按需上传一个独立的 Linux 程序，普通查询完成后进程退出。Nginx 和其他由用户安装的服务单独占用磁盘和内存。

在同一台机器上对比原 Go 版与本次 Rust 候选构建，amd64 程序从 9.22 MiB 增至 12.03 MiB。11 个场景的单次峰值内存中位数下降了 44.9% 至 58.2%。以下是两个常用场景。

| 查询 | Go 耗时 | Rust 耗时 | Go 峰值内存 | Rust 峰值内存 |
| --- | ---: | ---: | ---: | ---: |
| 概览 | 26.88 ms | 7.58 ms | 8.50 MiB | 4.63 MiB |
| 进程列表 | 363.65 ms | 328.70 ms | 9.00 MiB | 4.63 MiB |

测试在 WSL2 的 Ubuntu 22.04 amd64 容器中进行，限 1 核、512 MiB。每项测 3 轮，每轮 31 次，表中取三轮中位数的中位数。耗时包括进程启动和命令执行，进程列表含约 300 ms 的 CPU 采样。SSH 往返时间和桌面渲染不计入。内存按单个进程的峰值 RSS 统计。[查看全部场景、测试方法和限制](helper-rust.md#实测结果)

## 历史测试 · v0.1.1

[测量数据 JSON](benchmarks/v0.1.1-linux-amd64.json) · [对应版本 v0.1.1](https://github.com/qiweiff/star-ssh/releases/tag/v0.1.1)

**只用 SSH 终端和 SFTP 时，服务器需要多装什么？** 在这次 Debian 12 测试中，我们使用已有的 OpenSSH 服务，未安装 StarSSH 程序，未新增监听端口。启用可选的管理功能后，服务器保留了约 **7.49 MiB** 文件。查询结束后，空闲期间没有观察到常驻的 `star-ssh-helper` 进程。

以下数字只描述这台测试服务器。客户端、WebView、模型推理和本机 MCP 网关的开销均不计入。

## 开启和关闭 helper 的区别

| 服务器状态 | 会话相关进程 | 合计 RSS | StarSSH 文件 |
| --- | --- | ---: | --- |
| 连接前 | 1 个监听中的 sshd | 2,904 KiB | 无 |
| 一个终端和一个 SFTP 通道空闲 | 3 个 sshd、Bash、sftp-server | 23,804 KiB | 无 |
| 断开普通连接 3 秒后 | 1 个 sshd | 4,184 KiB | 无 |
| 开启 helper，查看系统和进程后保持终端和 SFTP 空闲 | 3 个 sshd、Bash、sftp-server | 24,860 KiB | 7.49 MiB |
| 第二次断开连接 3 秒后 | 1 个 sshd | 4,184 KiB | 7.49 MiB |

两次空闲会话各采样 60 秒，每秒一次，含首尾各 61 个观测点。表中 RSS 为各进程常驻内存之和的中位数，包含原本就存在的 SSH 服务，共享页可能重复计数。两轮会话是不同的进程，差值不能当作 helper 常驻内存。各阶段开始、结束时均只看到 TCP 22 监听。

在普通连接阶段，`/var/lib/star-ssh` 不存在。之后给测试账号准备了可写的空目录并开启 helper，选择默认数据目录。检查后留下了以下三个文件。

| 路径 | 字节数 | 用途 |
| --- | ---: | --- |
| `/var/lib/star-ssh/star-ssh-helper` | 7,856,290 | 通过 SSH 按需调用的 Linux amd64 程序 |
| `/var/lib/star-ssh/_star_ssh.json` | 19 | 数据目录标记 |
| `/var/lib/star-ssh/_data_location.json` | 33 | 数据目录位置 |

三个文件合计 7,856,342 字节，按文件长度计算。关闭 helper 传输不会自动删除它们。即使不开启 helper，SSH 登录本身也可能更新系统记录，本次观察到了 `lastlog` 和 `wtmp` 变化。

## 空闲和自动刷新时的 CPU

保持同一条 SSH 连接和两个通道，先空闲 60 秒，再按[进程面板的默认间隔](../src/components/ProcessManagerPanel.tsx)每 2.5 秒通过 SSH 请求一次 `process-list --json`。这两段使用同一个容器的 cgroup v2 计数器。

| 60 秒内的操作 | 容器累计 CPU 时间 | 平均占单核 |
| --- | ---: | ---: |
| 已启用 helper，无面板刷新 | 0.007611 秒 | 0.013% |
| 查询进程列表 24 次 | 0.318405 秒 | 0.531% |

平均占用 = `cpu.stat` 中 `usage_usec` 增量 ÷ 同一时段的实际微秒数 × 100%。包含 SSH 服务、短时命令和采样器。关闭进程面板的自动刷新可减少查询。这台容器里的进程很少，生产服务器的进程数量、负载和系统配置都会影响结果。

## 单次查询需要多少内存？

再以同一普通用户在测试机内分别运行两个命令。每种预热一次，然后用 GNU time 的 `%M` 记录 20 次独立调用。下表给出每次调用的最大 RSS，排除了桌面端和 SSH 服务。

| helper 子命令 | 峰值中位数 | 20 次的峰值范围 |
| --- | ---: | ---: |
| `system-info --json` | 6,784 KiB | 6,656–7,168 KiB |
| `process-list --json` | 7,296 KiB | 7,040–7,552 KiB |

## 测试方法与边界

- **环境**　Docker Desktop 隔离容器，Debian 12.15 x86_64，Linux 6.6.87.2 WSL2，OpenSSH 9.2p1，CPU 配额 1 核，内存上限 512 MiB。使用临时非 root 账号，SSH 端口只映射到测试电脑的回环地址。测试容器已移除。
- **客户端**　用 [v0.1.1 的 Rust SSH 代码](https://github.com/qiweiff/star-ssh/blob/v0.1.1/src-tauri/src/pure_ssh.rs)建立连接，打开一个 Bash 伪终端和一个 SFTP 通道，读取目录。第二轮调用[传输与版本检查逻辑](https://github.com/qiweiff/star-ssh/blob/v0.1.1/src-tauri/src/helper_transfer.rs)，使用 Windows x64 正式包内的 Linux amd64 helper。检查同一版本时没有再次上传。测试驱动直接调用后端，不模拟桌面点击。
- **观测**　用 `/proc/<pid>/status` 的 `VmRSS` 记录内存，用 `ss -ltun` 检查监听端口，用容器文件差异和 `stat` 核对文件。RSS 统计排除了容器初始化、保活和观测进程。断开指底层 SSH 连接关闭，桌面端关闭某个标签后，共享连接可能继续供其他通道复用。
- **范围**　未运行 Nginx、托管程序、Docker 工作负载或端口转发。主动配置这些功能会产生各自的进程、文件或端口。MCP 网关运行在客户端电脑上，详见[本机监听与授权](../SECURITY.md#ai--mcp-授权)。有关清理远端文件，请阅读[远端 helper 和 Nginx](../SECURITY.md#远端-helper-和-nginx)。

## English summary

The Rust helper for v0.2.32 runs on demand. In an isolated Ubuntu 22.04 amd64 container, median overview time fell from 26.88 to 7.58 ms and median peak RSS fell from 8.50 to 4.63 MiB compared with the Go helper. The executable grew from 9.22 to 12.03 MiB. These [candidate build measurements](benchmarks/helper-rust-amd64.txt) exclude SSH latency and desktop rendering.

**Historical baseline.** We tested StarSSH v0.1.1 against an isolated Debian 12.15 amd64 container with OpenSSH 9.2p1, a one-core quota and a 512 MiB memory limit. We used the project's Rust SSH backend and the Linux helper from the Windows x64 release. The measurements describe the **remote server**.

- A shell plus SFTP used the existing SSH service. There was no StarSSH data directory. SSH login records still changed.
- After enabling the optional helper and running system and process checks, the helper and two metadata files totaled **7,856,342 bytes (7.49 MiB)**. No helper process was present in either 60-second idle sample. Only TCP 22 was listening at the start and end of each phase.
- With the helper installed, the entire container averaged **0.013% of one CPU core** while idle and **0.531%** while fetching the process list 24 times in 60 seconds. Each query used a short-lived process. Median peak RSS over 20 separate invocations was 6,784 KiB for system information and 7,296 KiB for the process list.
- These are observations on a small test system. Process count and workload matter. Managed services, port forwarding and the client-side MCP gateway are outside this measurement. See the [sample data](benchmarks/v0.1.1-linux-amd64.json) and [AI setup guide](ssh-mcp.en.md).
