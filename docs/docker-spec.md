# star-ssh Docker 管理器 需求规格文档

> **文档版本**: v2.0  
> **前置条件**: 远程服务器已安装 Docker Engine (`docker` CLI 可用)

---

## 1. 功能清单

| 编号 | 功能 | 说明 |
|------|------|------|
| D1 | **容器列表** | 表格展示全部容器：名称、镜像、状态、端口、运行时长、CPU/内存 |
| D2 | **容器详情** | 展开行查看完整 inspect 信息（环境变量、卷、网络、Entrypoint） |
| D3 | **容器启停** | start / stop / restart / kill |
| D4 | **容器日志** | 实时 tail 或历史 N 行，支持关键词搜索 |
| D5 | **容器终端** | 一键 `docker exec -it` 进入容器 shell，复用现有终端 Tab |
| D6 | **删除容器** | 确认弹窗，支持 `--force` |
| D7 | **简易创建容器** | 表单：镜像、名称、端口映射、环境变量、卷、重启策略 |
| D8 | **镜像列表** | 仓库:标签、大小、创建时间 |
| D9 | **拉取镜像** | 输入 `name:tag`，支持进度展示 |
| D10 | **删除镜像** | 普通删除 + 批量清理 dangling |
| D11 | **Compose 项目列表** | `docker compose ls` 输出表格化 |
| D12 | **Compose 详情** | 项目下运行的 service 列表及各自状态 |
| D13 | **Compose 启停** | up / down / restart / pause / unpause |
| D14 | **Compose 日志** | 聚合查看项目下所有 service 日志 |
| D15 | **资源概览** | `docker stats` 一次性快照（所有容器 CPU / 内存） |
| D16 | **磁盘占用** | `docker system df` 镜像 / 容器 / 卷占用 |
| D17 | **分区导航** | 内侧栏：概览 / 容器 / 编排 / 镜像 / 网络 / 卷；详情和创建为面板内子页 |
| D18 | **搜索与批量** | 容器/编排/镜像关键字搜索，容器批量启停删除 |
| D19 | **网络管理** | 列表 / 创建 / 删除 / inspect / 连接与断开容器 |
| D20 | **卷管理** | 列表 / 创建 / 删除 / inspect / 打开 Mountpoint |
| D21 | **编排创建** | 写入远程 compose 文件后 `up -d`，支持重建 |
| D22 | **系统清理** | container / image / volume / network / system prune |

## 2. 前端面板布局

```
┌─ Docker ────────────────────────────────────────┐
│                                                  │
│  📊 概览                                         │
│  ┌─────────────────────────────────────────────┐ │
│  │ 容器 8/12  镜像 34  Compose 项目 3           │ │
│  │ 磁盘: 镜像 8.2G  卷 1.4G                    │ │
│  └─────────────────────────────────────────────┘ │
│                                                  │
│  ── Compose ──                        [+ 创建]  │
│  ┌─────────────────────────────────────────────┐ │
│  │ 📁 myapp         ● 运行中  3 services        │ │
│  │    /home/user/myapp/docker-compose.yml       │ │
│  │    [详情] [停止] [重启] [日志]                │ │
│  ├─────────────────────────────────────────────┤ │
│  │ 📁 blog          ○ 已停止  2 services        │ │
│  │    /home/user/blog/compose.yml               │ │
│  │    [详情] [启动]                              │ │
│  └─────────────────────────────────────────────┘ │
│                                                  │
│  ── 容器 ──                                      │
│  ┌─────────────────────────────────────────────┐ │
│  │ ● nginx-prod    nginx:alpine     :80→8080    │ │
│  │   已运行 3d    CPU 0.2%    Mem 12MB          │ │
│  │   [停止] [重启] [日志] [终端] [删除]         │ │
│  ├─────────────────────────────────────────────┤ │
│  │ ○ redis-cache (已停止)  redis:7              │ │
│  │   [启动] [删除]                               │ │
│  └─────────────────────────────────────────────┘ │
│                                                  │
│  ── 镜像 ──                           [拉取]    │
│  ┌─────────────────────────────────────────────┐ │
│  │ nginx:alpine    42MB     3 周前              │ │
│  │ redis:7         117MB    2 周前              │ │
│  │ mysql:8.0       567MB    5 天前              │ │
│  └─────────────────────────────────────────────┘ │
└──────────────────────────────────────────────────┘
```

## 3. 详细功能规格

### 3.1 Compose 项目列表 (D11)

**命令**: `star-ssh-helper docker compose-list --json`

**输出**:

```json
[
  {
    "name": "myapp",
    "status": "running",
    "configFiles": "/home/user/myapp/docker-compose.yml",
    "services": [
      { "name": "web", "image": "myapp:latest", "status": "running", "ports": ["80:3000"] },
      { "name": "db", "image": "postgres:15", "status": "running", "ports": [] },
      { "name": "redis", "image": "redis:7", "status": "running", "ports": [] }
    ]
  }
]
```

**实现**: helper 解析 `docker compose ls --format json`，再对每个项目调用 `docker compose -f <file> ps --format json` 获取 service 列表。

### 3.2 Compose 启停 (D13)

| 操作 | `docker compose` 命令 |
|------|----------------------|
| up | `docker compose -f <file> up -d` |
| down | `docker compose -f <file> down` |
| restart | `docker compose -f <file> restart` |
| stop | `docker compose -f <file> stop` |
| pause | `docker compose -f <file> pause` |
| unpause | `docker compose -f <file> unpause` |

### 3.3 Compose 日志 (D14)

`docker compose -f <file> logs --tail 500`
返回聚合日志字符串，前端展示在可滚动区域，支持搜索过滤。

### 3.4 容器列表 (D1)

**命令**: `star-ssh-helper docker container-list --no-stats --json`

**输出**:

```json
[
  {
    "id": "abc123...",
    "name": "nginx-prod",
    "image": "nginx:alpine",
    "state": "running",
    "status": "Up 3 days",
    "ports": [{ "host": "0.0.0.0:8080", "container": "80/tcp" }],
    "cpuPercent": 0.23,
    "memUsage": "12.4MB",
    "memLimit": "2GB",
    "createdAt": "2026-05-28T10:00:00Z"
  }
]
```

**实现**: 默认只解析 `docker ps -a --format '{{json .}}'`，保证列表快速返回；需要资源快照时显式追加 `--stats`，再并行获取 `docker stats --no-stream --format '{{json .}}'`。

### 3.5 容器详情 (D2)

点击容器展开时调用 `docker inspect <name>`，返回完整 JSON。前端渲染精简面板：

- 基本信息: ID、创建时间、平台、重启策略
- 配置: Image、Entrypoint、Cmd、Env、WorkingDir
- 网络: 网络名、IP、端口映射
- 挂载: 类型、源路径、目标路径、读写模式

### 3.6 容器日志 (D4)

- 不跟随模式: 获取最后 N 行（默认 200），`docker logs --tail 200 <name>`
- 跟随模式: `docker logs --tail 100 -f <name>` 流式追加
- 前端提供行数选择 (100/200/500/1000) 和开始/停止跟随按钮
- 日志区域可选中复制

### 3.7 容器终端 (D5)

复用现有 `useTerminalTabs` 的 `openTerminalAtPath` 不适用——需要 `docker exec`。

方案: 新增能力，在现有 SSH 连接的终端 pane 中发送 `docker exec -it <name> /bin/sh` (优先 `/bin/bash`)。这会在当前已连接的终端中执行，不需要新连接。

```typescript
// 在已有终端 pane 中执行
await invoke("ssh_write", { sessionId, data: `docker exec -it ${containerName} /bin/sh\r` });
```

或者更优雅: 给 SSH session 增加 `exec_command` 能力，打开一个非 shell 的 exec 通道。但首版用简单方案即可。

### 3.8 简易创建容器 (D7)

表单字段:

| 字段 | 类型 | 说明 |
|------|------|------|
| 镜像 | Input + 自动补全本地镜像 | 必填，如 `nginx:alpine` |
| 容器名称 | Input | 可选，不填则由 Docker 生成 |
| 端口映射 | Form.List | host:container，如 `8080:80` |
| 环境变量 | Form.List | KEY=VALUE |
| 卷挂载 | Form.List | host路径:容器路径 |
| 重启策略 | Select | no(默认) / always / unless-stopped / on-failure |

生成命令: `docker run -d --name <name> -p <ports> -e <envs> -v <vols> --restart <policy> <image>`

### 3.9 磁盘占用 (D16)

`docker system df --format '{{json .}}'` 解析，展示:

| 类型 | 总数 | 活跃 | 大小 | 可回收 |
|------|------|------|------|--------|
| Images | 34 | 28 | 8.2GB | 2.1GB |
| Containers | 12 | 8 | 1.4GB | 0.3GB |
| Volumes | 5 | 5 | 0.5GB | 0 |

## 4. 架构设计

```
React (`src/components/docker/`)
  ↓ invoke
Rust (src-tauri/src/docker.rs)
  ↓ SSH exec
Go helper (helper/docker.go)
  ↓ docker CLI
Docker Engine (用户自行安装)
```

```
star-ssh-helper docker <subcommand> [--json] [flags]

子命令:
  dashboard                 轻量计数 + 磁盘占用
  container-list            容器列表（不 inspect 全量）
  container-inspect <name>  容器详情
  container-control <name> --action start|stop|restart|kill|pause|unpause
  container-delete <name> [--force]
  container-run <json>      创建并启动容器

  image-list / image-delete / image-prune

  compose-list              不含 service 明细
  compose-ps <file>
  compose-control <file> --action up|down|restart|stop|pause|unpause|kill|recreate
  compose-logs <file> --tail N

  network-list / inspect / create / delete / connect / disconnect
  volume-list / inspect / create / delete
  prune --kind container|image|volume|network|system
  system-df
```

## 5. 数据模型 (TypeScript)

```typescript
export type DockerContainerInfo = {
  id: string;
  name: string;
  image: string;
  state: "running" | "paused" | "restarting" | "exited" | "dead" | "created";
  status: string;           // "Up 3 days"
  ports: { host: string; container: string }[];
  cpuPercent: number;
  memUsage: string;         // "12.4MB"
  memLimit: string;         // "2GB"
  createdAt: string;        // ISO 8601
};

export type DockerContainerDetail = {
  id: string;
  name: string;
  image: string;
  state: DockerContainerInfo["state"];
  platform: string;
  restartPolicy: string;
  entrypoint?: string[];
  cmd?: string[];
  env: string[];
  workingDir: string;
  networks: { name: string; ip: string; gateway: string }[];
  mounts: { type: string; source: string; destination: string; mode: string }[];
  ports: DockerContainerInfo["ports"];
};

export type DockerImageInfo = {
  id: string;
  repoTag: string;          // "nginx:alpine"
  size: string;             // "42MB"
  created: string;          // "3 weeks ago"
  dangling: boolean;
};

export type DockerComposeProject = {
  name: string;
  status: "running" | "stopped" | "partial";
  configFiles: string;
  services: DockerComposeService[];
};

export type DockerComposeService = {
  name: string;
  image: string;
  status: string;
  ports: string[];
};

export type DockerStats = {
  containers: { name: string; cpuPercent: number; memUsage: string; memLimit: string }[];
};

export type DockerSystemDf = {
  images: { total: number; active: number; size: string; reclaimable: string };
  containers: { total: number; active: number; size: string; reclaimable: string };
  volumes: { total: number; active: number; size: string; reclaimable: string };
};

export type DockerContainerCreateRequest = {
  image: string;
  name?: string;
  ports: string[];           // "8080:80"
  env: string[];             // "KEY=VALUE"
  volumes: string[];         // "/host/path:/container/path"
  restartPolicy: "no" | "always" | "unless-stopped" | "on-failure";
};
```

## 6. 文件新增清单

```
Go helper:
  helper/docker.go                   (~400 行)

Rust:
  src-tauri/src/docker.rs            (~300 行)
  src-tauri/src/lib.rs               (+15 行, 注册命令)

React:
  src/components/DockerPanel.tsx     (~800 行)
  src/types.ts                       (+40 行, Docker 类型)
  src/App.css                        (+60 行, 样式)
  src/App.tsx                        (+15 行, Tab 入口)

文档:
  docs/docker-spec.md                (本文件)
```

## 7. 实施计划

v2 已完成前 3 期：把现有能力做好用、编排创建/重建、网络与卷。第 4 期（镜像 build/仓库/daemon.json/实时 stats）不做。

## 8. 边界说明

| 边界 | 处理方式 |
|------|---------|
| Docker 未安装 | `docker` 命令不存在 → helper 返回错误 → 前端显示引导提示 |
| Docker daemon 未运行 | `docker ps` 返回 `Cannot connect` → 前端显示"docker daemon 未运行" |
| 用户无 docker 权限 | `permission denied` → 提示将用户加入 `docker` 组 |
| pull 超时 | 前端展示已拉取的层和进度，可取消 |
| compose v1 vs v2 | `docker compose` 语法（v2 插件，首版以此为准）。检测 `docker-compose` 独立命令作为降级 |
| 挂载路径不存在 | Docker 自动创建目录（默认行为），不在此层面校验 |
| 端口冲突 | Docker 自身报错（bind: address already in use），前端展示错误信息 |

## 9. 与现有功能的联动（未来可做，v1 不做）

| 现有功能 | 联动 |
|---------|------|
| 端口转发 | 一键将容器端口映射到本地 |
| 文件管理器 | 从容器卷路径跳转到文件管理器 |
| 工具箱 nginx | 为容器端口创建反向代理 + HTTPS |

v1 聚焦 Docker 本身的管理能力，不给现有工具箱增加耦合。

---

**文档结束。**
