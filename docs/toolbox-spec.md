# star-ssh 工具箱 (Toolbox) 需求规格文档

> 本文记录早期设计。文中的 Go Helper 已由 [Rust Helper](helper-rust.md) 取代。当前客户端将本地 CA 库加密保存在应用数据目录的 `ca/authorities.json`，下文的单份 CA 文件和同步路径已经过时。实际存储与授权方式见[安全与隐私说明](../SECURITY.md)。

> **文档版本**: v1.1  
> **目标项目**: star-ssh (基于 Tauri 2 + React 19 的桌面 SSH 管理客户端)  
> **关联需求**: 自签 CA 证书体系、独立 nginx 部署、网站管理、一键信任下发  

---

## 目录

1. [功能概述](#1-功能概述)
2. [整体架构](#2-整体架构)
3. [技术栈补充](#3-技术栈补充)
4. [后端设计 — Go helper 扩展](#4-后端设计--go-helper-扩展)
5. [后端设计 — Rust (Tauri) 新增命令](#5-后端设计--rust-tauri-新增命令)
6. [前端设计 — React 组件](#6-前端设计--react-组件)
7. [数据模型](#7-数据模型)
8. [命令行接口规范 (helper CLI)](#8-命令行接口规范-helper-cli)
9. [Tauri invoke 命令规范](#9-tauri-invoke-命令规范)
10. [文件布局](#10-文件布局)
11. [安全设计](#11-安全设计)
12. [实施计划](#12-实施计划)
13. [附录：场景矩阵](#13-附录场景矩阵)

---

## 1. 功能概述

### 1.1 用户故事

> 作为运维人员，我希望在不污染系统环境的前提下，快速在任意远程服务器上部署一套独立的 nginx + HTTPS 方案，并让所有管理的服务器信任同一套自签 CA，实现内网全站 HTTPS。

### 1.2 功能清单

| 编号 | 功能 | 说明 |
|------|------|------|
| F1 | **CA 管理** | 生成/导出/重新生成本地 CA 密钥对 |
| F2 | **Nginx 安装** | 在远程服务器隔离目录安装独立 nginx |
| F3 | **Nginx 启停** | 启动/停止/重启 nginx，查看运行状态 |
| F4 | **网站管理** | 创建/编辑/删除反向代理站点，自动绑定证书 |
| F5 | **自签证书签发** | 为域名/IP 签发服务端证书，部署到远程 |
| F6 | **信任下发** | 一键安装 CA 根证书到远程服务器系统信任区 |
| F7 | **信任状态** | 查看哪些服务器已信任、哪些签发证书有效 |

### 1.3 核心设计原则

- **远端范围**: 首版仅支持 Linux 远程服务器 (`linux-amd64` / `linux-arm64`)
- **完全隔离**: nginx 安装到用户目录 (如 `~/.cache/star-ssh/nginx/`)，不触及系统 nginx 路径
- **Tauri 分发 nginx**: nginx 二进制放在 Tauri resources 中，用户执行安装时由 Tauri 通过 SFTP 上传到远程，再由 helper 安装
- **CA 私钥同步**: `ca.key` 纳入当前加密同步快照，服务端只保存密文
- **签发在本地**: 远程生成 CSR → 传回本地用 ca.key 签名 → 上传签名证书到远程
- **信任一键化**: 适配不同 Linux 发行版的证书安装命令，默认当前 SSH 用户具备写入系统信任区和刷新信任库的权限；不处理 sudo 密码
- **站点级 HTTPS 端口**: 每个站点可自定义 nginx 监听端口；相同端口可通过 `server_name` 按域名/IP 分流，不同端口可独立监听

---

## 2. 整体架构

```
star-ssh (桌面客户端)
│
├─ Tauri (Rust 后端)
│   ├─ 存储 CA 密钥对 (本地 app data)
│   ├─ 存储已签发证书记录 (本地 app data)
│   ├─ 持有 nginx 资源文件并按需上传到远程 Linux
│   ├─ 封装 SSH 连接 + 文件传输
│   └─ invoke 命令层 (Rust → Go helper)
│
├─ React (前端)
│   ├─ 工具箱面板 (ToolboxPanel)
│   ├─ CA 管理界面
│   ├─ 网站管理界面
│   └─ 证书管理界面
│
└─ star-ssh-helper (Go 远程二进制)
    ├─ toolbox nginx     — nginx 安装/管理
    ├─ toolbox cert      — 证书签发/部署
    ├─ toolbox trust     — 根证书信任安装
    └─ toolbox website   — 网站配置管理
```

### 2.1 实施约束

- 首版远程服务器仅支持 Linux；非 Linux 远程服务器直接在 UI 中提示不支持。
- 工具箱远程能力依赖 `star-ssh-helper`。如果当前连接未启用“传输 star-ssh-helper”，工具箱 UI 不自动执行远程操作，展示与「服务器设置」面板一致的提示，引导用户在连接配置中启用 helper。
- `ca.key` 不做额外本地口令保护；本地保护依赖 app data 文件权限，同步时使用客户端持有的账号数据密钥加密。
- `ca.key`、`ca.crt` 与 `issued/` 证书签发记录需要加入同步快照，确保跨设备后 CA 与签发历史一致。

### 2.2 证书签发流程

```
┌─ 本地 (Tauri/Rust) ─────┐        ┌─ 远程 (helper/Go) ──────────┐
│                          │        │                              │
│ ① 用户发起签发请求        │  SSH   │ ② helper cert csr-gen        │
│    → invoke Tauri cmd    │ ────→  │    生成 server.key + .csr    │
│                          │        │                              │
│                          │  SFTP  │                              │
│                          │ ←────  │ ③ 传回 .csr 到本地 tmp       │
│                          │        │                              │
│ ④ 用本地 ca.key 签名      │        │                              │
│    → 生成 server.crt      │        │                              │
│                          │        │                              │
│                          │  SFTP  │                              │
│                          │ ────→  │ ⑤ 上传 server.crt + ca.crt   │
│                          │        │    到 ~/.cache/star-ssh/     │
│                          │        │    certs/<domain>/           │
│                          │        │                              │
│                          │  SSH   │                              │
│                          │ ────→  │ ⑥ helper website update      │
│                          │        │    注入证书路径到 nginx conf  │
│                          │        │    nginx -s reload           │
└──────────────────────────┘        └──────────────────────────────┘
```

---

## 3. 技术栈补充

### 3.1 Go helper 新增依赖

```go
// Go 标准库 (无需外部依赖)
import (
    "crypto/ecdsa"       // 远程 server.key 生成
    "crypto/rand"        // 随机数
    "crypto/x509"        // CSR 生成/解析
    "crypto/x509/pkix"   // PKIX 扩展
    "encoding/pem"       // PEM 编码
    "math/big"           // 序列号
    "net"                // 端口检测
    "os/exec"            // 运行外部命令 (nginx)
    "text/template"      // nginx 配置模板渲染
)
```

### 3.2 nginx 二进制分发

首版不把 nginx 内置到 `star-ssh-helper`。nginx 二进制作为 Tauri 资源随桌面端分发，在用户执行安装时上传到远程服务器。

```
src-tauri/resources/
├── nginx-linux-amd64
└── nginx-linux-arm64
```

安装流程:

1. Tauri 根据远程平台选择 `nginx-linux-amd64` 或 `nginx-linux-arm64`。
2. Tauri 通过 SFTP 上传 nginx 到远程临时路径，如 `~/.cache/star-ssh/tmp/nginx-install`.
3. Tauri 调用 `star-ssh-helper toolbox nginx install --nginx-bin ~/.cache/star-ssh/tmp/nginx-install --json`.
4. helper 校验临时 nginx 文件存在且可执行，然后复制到 `~/.cache/star-ssh/nginx/sbin/nginx` 并设置权限 0700。
5. helper 安装完成后可清理临时文件。

---

## 4. 后端设计 — Go helper 扩展

### 4.1 新增子命令结构

```
star-ssh-helper toolbox <subcommand> [--json] [flags]
```

### 4.2 `toolbox nginx` — nginx 管理

```bash
# 安装 nginx (nginx 二进制由 Tauri 预先上传)
star-ssh-helper toolbox nginx install \
  --nginx-bin /home/user/.cache/star-ssh/tmp/nginx-install \
  --json

# 检测 nginx 是否已安装
star-ssh-helper toolbox nginx status --json

# 启停
star-ssh-helper toolbox nginx start --json
star-ssh-helper toolbox nginx stop --json
star-ssh-helper toolbox nginx restart --json
star-ssh-helper toolbox nginx reload --json

# 卸载
star-ssh-helper toolbox nginx uninstall --json
```

**install 逻辑**:
1. 创建目录结构: `~/.cache/star-ssh/nginx/{sbin,conf,conf.d,logs,run}`
2. 校验 `--nginx-bin` 指向 Tauri 上传的 nginx 二进制
3. 复制 nginx 二进制到 `sbin/nginx`，设置权限 0700
4. 生成 `conf/nginx.conf` (包含 `include conf.d/*.conf;`)
5. 创建空 `conf.d/` 目录
6. 返回安装信息 JSON

**端口冲突处理**:
```
创建网站时检测到端口被非 star-ssh 管理的进程占用 → 返回错误 + 占用进程信息
用户可在 UI 中更换端口重试
```

**status 输出**:
```json
{
  "installed": true,
  "version": "1.26.2",
  "binPath": "/home/user/.cache/star-ssh/nginx/sbin/nginx",
  "configPath": "/home/user/.cache/star-ssh/nginx/conf/nginx.conf",
  "running": true,
  "pid": 12345,
  "ports": [8443, 9443],
  "uptime": "2h 35m",
  "errorLog": null
}
```

### 4.3 `toolbox website` — 网站管理

```bash
# 创建网站 (反向代理 + 自签证书)
star-ssh-helper toolbox website create \
  --domain api.example.com \
  --target localhost:3000 \
  --port 8443 \
  --cert /home/user/.cache/star-ssh/certs/api.example.com \
  --json

# 列出所有网站
star-ssh-helper toolbox website list --json

# 删除网站
star-ssh-helper toolbox website delete --domain api.example.com --json

# 启用/禁用
star-ssh-helper toolbox website disable --domain api.example.com --json
star-ssh-helper toolbox website enable --domain api.example.com --json
```

**create 逻辑**:
1. 验证域名/IP 格式
2. 检测用户选择的监听端口是否可用，或是否已被当前 star-ssh nginx 管理的站点复用
3. 从模板渲染 nginx site 配置
4. 写入 `~/.cache/star-ssh/nginx/conf.d/<domain>.conf`
5. `nginx -t` 检查配置语法
6. `nginx -s reload` 热加载
7. 返回站点信息 JSON

**nginx 站点配置模板**:
```nginx
# star-ssh managed — do not edit manually
# site: {{.Domain}}  created: {{.CreatedAt}}

server {
    listen {{.Port}} ssl;
    server_name {{.Domain}};

    ssl_certificate     {{.CertDir}}/server.crt;
    ssl_certificate_key {{.CertDir}}/server.key;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers HIGH:!aNULL:!MD5;

    location / {
        proxy_pass http://{{.Target}};
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

**端口模型**:

- `{{.Port}}` 来自网站创建请求，用户可以为每个站点选择监听端口。
- 多个站点可以共用同一个端口，此时 nginx 通过 `server_name` 按域名/IP 分流。
- 不同站点也可以监听不同端口。
- 如果端口已被非 star-ssh 管理的进程占用，返回端口冲突错误并提示用户更换端口。
- 如果端口已被当前 star-ssh nginx 的其他 server block 使用，允许复用。

### 4.4 `toolbox cert` — 证书签发

```bash
# 生成 CSR (在远程执行)
star-ssh-helper toolbox cert csr-gen \
  --domain api.example.com \
  --ips 10.0.1.5 \
  --out-dir /tmp/star-ssh-csr \
  --json

# 部署证书 (在远程执行，接收已签名的证书)
star-ssh-helper toolbox cert deploy \
  --domain api.example.com \
  --cert <base64-encoded-server-crt> \
  --ca-cert <base64-encoded-ca-crt> \
  --json

# 列出已部署的证书
star-ssh-helper toolbox cert list --json

# 查看证书详情
star-ssh-helper toolbox cert info --domain api.example.com --json

# 删除证书
star-ssh-helper toolbox cert delete --domain api.example.com --json
```

**csr-gen 输出**:
```json
{
  "domain": "api.example.com",
  "csr": "-----BEGIN CERTIFICATE REQUEST-----\n...",
  "csrFile": "/tmp/star-ssh-csr/api.example.com.csr",
  "keyFile": "/tmp/star-ssh-csr/api.example.com.key",
  "san": ["api.example.com", "10.0.1.5"]
}
```

### 4.5 `toolbox trust` — 信任下发

```bash
# 安装 CA 根证书到系统信任区
star-ssh-helper toolbox trust install --ca-cert <base64> --json

# 检查是否已信任
star-ssh-helper toolbox trust check --ca-fingerprint <sha256> --json
```

**install 逻辑** (按发行版路由):
```go
func installCATrust(caCertPEM string) error {
    switch detectOS() {
    case "debian", "ubuntu":
        // /usr/local/share/ca-certificates/star-ssh-ca.crt
        // update-ca-certificates
    case "rhel", "centos", "fedora":
        // /etc/pki/ca-trust/source/anchors/star-ssh-ca.crt
        // update-ca-trust
    case "alpine":
        // /usr/local/share/ca-certificates/star-ssh-ca.crt
        // update-ca-certificates
    case "arch":
        // /etc/ca-certificates/trust-source/anchors/star-ssh-ca.crt
        // trust extract-compat
    default:
        return fmt.Errorf("unsupported OS: %s", ...)
    }
}
```

**权限约束**:

- 首版不使用 `sudo`，也不收集或转发 sudo 密码。
- helper 直接以当前 SSH 用户执行复制证书和刷新信任库命令。
- 如果当前用户无权限写入系统信任目录或执行刷新命令，返回权限错误，UI 提示用户切换到具备权限的 SSH 用户后重试。

---

## 5. 后端设计 — Rust (Tauri) 新增命令

### 5.1 CA 管理命令 (纯本地)

```rust
// 生成 CA 密钥对 (ECDSA P-256, 10 年有效期)
#[tauri::command]
fn toolbox_ca_generate(app: AppHandle) -> Result<CaInfo, String>;

// 获取 CA 信息
#[tauri::command]
fn toolbox_ca_info(app: AppHandle) -> Result<Option<CaInfo>, String>;

// 导出根证书 (返回 PEM 字符串)
#[tauri::command]
fn toolbox_ca_export(app: AppHandle) -> Result<String, String>;

// 重新生成 CA (确认后删除旧 CA，生成新的)
#[tauri::command]
fn toolbox_ca_regenerate(app: AppHandle) -> Result<CaInfo, String>;
```

**CA 存储位置**: `{app_data_dir}/ca/ca.key` + `{app_data_dir}/ca/ca.crt`

**同步要求**:

- `ca/ca.key`、`ca/ca.crt` 必须加入现有配置同步快照。
- 同步时由桌面端使用账号数据密钥加密，服务端仅保存 CA 条目密文。
- 首版不为 `ca.key` 增加额外本地口令保护。

### 5.2 证书签发命令 (本地 CA 签名)

```rust
// 用本地 CA 签名远程 CSR，生成 server.crt
// 流程: 远程生成 CSR → SFTP 下载 CSR → 本地签名 → SFTP 上传 .crt
#[tauri::command]
async fn toolbox_cert_sign(
    app: AppHandle,
    connection: ConnectionConfig,
    domain: String,
    san_ips: Vec<String>,
    valid_days: u32,
) -> Result<CertSignResult, String>;
```

### 5.3 远程操作命令 (SSH → helper)

```rust
// 安装 nginx
#[tauri::command]
async fn toolbox_nginx_install(
    connection: ConnectionConfig,
) -> Result<NginxStatus, String>;

// 启停
#[tauri::command]
async fn toolbox_nginx_control(
    connection: ConnectionConfig,
    action: String, // "start" | "stop" | "restart" | "reload"
) -> Result<NginxStatus, String>;

// 状态
#[tauri::command]
async fn toolbox_nginx_status(
    connection: ConnectionConfig,
) -> Result<NginxStatus, String>;

// 网站 CRUD
#[tauri::command]
async fn toolbox_website_create(
    connection: ConnectionConfig,
    request: WebsiteCreateRequest,
) -> Result<WebsiteInfo, String>;

#[tauri::command]
async fn toolbox_website_list(
    connection: ConnectionConfig,
) -> Result<Vec<WebsiteInfo>, String>;

#[tauri::command]
async fn toolbox_website_delete(
    connection: ConnectionConfig,
    domain: String,
) -> Result<(), String>;

// 信任下发
#[tauri::command]
async fn toolbox_trust_install(
    connection: ConnectionConfig,
    ca_cert: String, // base64 encoded PEM
) -> Result<(), String>;

#[tauri::command]
async fn toolbox_trust_check(
    connection: ConnectionConfig,
) -> Result<TrustCheckResult, String>;
```

**远程命令前置约束**:

- 所有远程 toolbox 命令在执行前必须检查当前连接是否启用了 `installStarSshHelper`。
- 未启用时不尝试远程执行，前端参考「服务器设置」标签页展示“需要 star-ssh-helper”的提示，引导用户在连接配置中启用 helper。
- 首版仅允许 Linux 远程服务器；非 Linux 直接返回不支持错误。

**nginx 安装前置流程**:

1. 检查远程平台和架构，仅允许 `linux-amd64` / `linux-arm64`。
2. 根据远程架构选择 Tauri resources 中的 nginx 二进制。
3. 通过 SFTP 上传 nginx 到远程临时路径。
4. 调用 `toolbox nginx install --nginx-bin <remote-temp-path> --json`。
5. helper 将临时 nginx 文件复制到正式安装目录。

---

## 6. 前端设计 — React 组件

### 6.1 组件树

```
App.tsx
└─ ToolboxPanel.tsx (新增, 右侧 Tab)
    ├─ CaManager (CA 管理区)
    │   ├─ CaStatusCard    (CA 状态卡片)
    │   ├─ ExportCaButton  (导出根证书)
    │   └─ RegenerateButton (重新生成)
    │
    ├─ NginxManager (nginx 管理区)
    │   ├─ NginxStatusBar  (运行状态 + 启停按钮)
    │   ├─ NginxInstallAction (安装按钮)
    │   └─ WebsiteList     (网站列表)
    │       ├─ WebsiteCard (每个网站卡片)
    │       │   ├─ 域名、目标、证书状态
    │       │   ├─ EditWebsiteModal
    │       │   └─ DeleteWebsiteButton
    │       └─ CreateWebsiteModal
    │
    ├─ CertManager (证书管理区)
    │   ├─ CertList       (已签发证书列表)
    │   │   └─ CertCard  (每个证书: 域名、到期日、关联服务器)
    │   └─ IssueCertModal (签发新证书: 域名/IP、有效期)
    │
    └─ TrustManager (信任状态区)
        ├─ TrustStatusList (所有已连接服务器列表)
        │   └─ TrustRow   (服务器名 + 信任状态 ✓/✗)
        └─ TrustInstallButton (一键下发)
```

### 6.2 ToolboxPanel 主界面布局

```
┌─ 工具箱 ──────────────────────────────────────┐
│                                                │
│  🔐 star-ssh CA                     [导出] [···]│
│  ┌───────────────────────────────────────────┐ │
│  │ ECDSA P-256        到期: 2036-05-28       │ │
│  │ 指纹: SHA256:ABCD...1234                  │ │
│  └───────────────────────────────────────────┘ │
│                                                │
│  🌐 Nginx 管理                                 │
│  ┌───────────────────────────────────────────┐ │
│  │ ● 运行中  :8443    已运行 2h 35m           │ │
│  │ [停止] [重启] [重载配置]                   │ │
│  │ ── 网站列表 ──                  [+ 添加]  │ │
│  │ api.example.com                           │ │
│  │   → localhost:3000   🔒 自签证书           │ │
│  │   [编辑] [删除] [禁用]                     │ │
│  └───────────────────────────────────────────┘ │
│                                                │
│  📜 证书管理                       [+ 签发]   │
│  ┌───────────────────────────────────────────┐ │
│  │ api.example.com     2027-05-31 到期       │ │
│  │   部署于: prod-web-01                     │ │
│  │   [重新签发] [吊销]                       │ │
│  └───────────────────────────────────────────┘ │
│                                                │
│  ✅ 信任状态                                   │
│  ┌───────────────────────────────────────────┐ │
│  │ ✓ prod-web-01     ✓ prod-web-02           │ │
│  │ ✗ test-server        [下发根证书]         │ │
│  └───────────────────────────────────────────┘ │
└────────────────────────────────────────────────┘
```

### 6.3 组件状态管理

ToolboxPanel 内部管理自己的状态，不依赖全局 store:

```typescript
// ToolboxPanel 内部状态
type ToolboxState = {
  ca: CaInfo | null;
  nginx: NginxStatus | null;
  websites: WebsiteInfo[];
  certs: CertInfo[];
  trustStatus: Map<string, boolean>; // serverId → trusted
  loading: boolean;
};
```

### 6.4 Props 接口

```typescript
type ToolboxPanelProps = {
  connected: boolean;
  connection?: ConnectionPayload;  // 当前活动 tab 的连接信息
  sessionId: string | null;
};
```

远程工具箱功能可用条件:

- `connected === true`
- `connection?.installStarSshHelper === true`
- 远程平台为 Linux

如果当前连接未启用 helper，ToolboxPanel 不展示远程操作表单，改为展示与「服务器设置」标签页一致的提示，引导用户到连接管理中启用“传输 star-ssh-helper”。

---

## 7. 数据模型

### 7.1 Rust 模型 (src-tauri/src/models.rs)

```rust
// CA 信息
#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CaInfo {
    pub(crate) fingerprint: String,      // SHA256 指纹
    pub(crate) algorithm: String,        // "ECDSA P-256"
    pub(crate) not_before: String,       // ISO 8601
    pub(crate) not_after: String,        // ISO 8601
    pub(crate) serial: String,
    pub(crate) has_key: bool,            // ca.key 是否存在
}

// Nginx 状态
#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NginxStatus {
    pub(crate) installed: bool,
    pub(crate) version: Option<String>,
    pub(crate) running: bool,
    pub(crate) pid: Option<u32>,
    pub(crate) ports: Vec<u16>,          // 当前 star-ssh nginx 配置中使用的监听端口
    pub(crate) uptime: Option<String>,
    pub(crate) error: Option<String>,
}

// 网站信息
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WebsiteInfo {
    pub(crate) domain: String,
    pub(crate) target: String,           // localhost:3000
    pub(crate) port: u16,                // 该站点的 HTTPS 监听端口
    pub(crate) has_cert: bool,
    pub(crate) cert_expiry: Option<String>,
    pub(crate) enabled: bool,
    pub(crate) created_at: String,
}

// 网站创建请求
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WebsiteCreateRequest {
    pub(crate) domain: String,
    pub(crate) target: String,
    pub(crate) port: u16,
    pub(crate) cert_dir: Option<String>,    // 如果为空则使用 ~/.cache/star-ssh/certs/<domain>
}

// 证书信息
#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CertInfo {
    pub(crate) domain: String,
    pub(crate) san: Vec<String>,
    pub(crate) not_before: String,
    pub(crate) not_after: String,
    pub(crate) deployed_to: Vec<String>,     // 部署到的服务器 ID 列表
    pub(crate) fingerprint: String,
}

// 证书签发结果
#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CertSignResult {
    pub(crate) domain: String,
    pub(crate) cert_pem: String,
    pub(crate) fingerprint: String,
    pub(crate) expires_at: String,
}

// 信任检查结果
#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TrustCheckResult {
    pub(crate) trusted: bool,
    pub(crate) installed_fingerprint: Option<String>,
}
```

### 7.2 TypeScript 类型 (src/types.ts)

```typescript
export type ToolboxCaInfo = {
  fingerprint: string;
  algorithm: string;
  notBefore: string;
  notAfter: string;
  serial: string;
  hasKey: boolean;
};

export type ToolboxNginxStatus = {
  installed: boolean;
  version?: string;
  running: boolean;
  pid?: number;
  ports: number[];
  uptime?: string;
  error?: string;
};

export type ToolboxWebsiteInfo = {
  domain: string;
  target: string;
  port: number; // 该站点的 HTTPS 监听端口
  hasCert: boolean;
  certExpiry?: string;
  enabled: boolean;
  createdAt: string;
};

export type ToolboxWebsiteCreateRequest = {
  connection: ConnectionConfig;
  domain: string;
  target: string;
  port: number;
  certDir?: string; // 不填写时使用 ~/.cache/star-ssh/certs/<domain>
};

export type ToolboxCertInfo = {
  domain: string;
  san: string[];
  notBefore: string;
  notAfter: string;
  deployedTo: string[];
  fingerprint: string;
};

export type ToolboxCertSignResult = {
  domain: string;
  certPem: string;
  fingerprint: string;
  expiresAt: string;
};

export type ToolboxTrustResult = {
  trusted: boolean;
  installedFingerprint?: string;
};
```

---

## 8. 命令行接口规范 (helper CLI)

### 8.1 通用约定

- 所有命令支持 `--json` 标志，输出机器可读 JSON 到 stdout
- 无 `--json` 时输出人类可读文本到 stdout
- 错误输出到 stderr
- 退出码: 0=成功, 1=一般错误, 2=权限不足, 3=端口冲突

### 8.2 完整命令参考

| 命令 | 说明 | JSON 输出类型 |
|------|------|-------------|
| `toolbox nginx install --nginx-bin PATH --json` | 安装 nginx，PATH 为 Tauri 上传的远程临时 nginx 文件 | `NginxStatus` |
| `toolbox nginx status --json` | 查看状态 | `NginxStatus` |
| `toolbox nginx start --json` | 启动 | `NginxStatus` |
| `toolbox nginx stop --json` | 停止 | `NginxStatus` |
| `toolbox nginx restart --json` | 重启 | `NginxStatus` |
| `toolbox nginx reload --json` | 重载配置 | `NginxStatus` |
| `toolbox nginx uninstall --json` | 卸载 | `{}` |
| `toolbox website create --domain X --target Y --port N [--cert Z] --json` | 创建网站 | `WebsiteInfo` |
| `toolbox website list --json` | 列出网站 | `[]WebsiteInfo` |
| `toolbox website delete --domain X --json` | 删除网站 | `{}` |
| `toolbox website enable --domain X --json` | 启用 | `{}` |
| `toolbox website disable --domain X --json` | 禁用 | `{}` |
| `toolbox cert csr-gen --domain X [--ips IP1,IP2] --out-dir D --json` | 生成 CSR | `CsrGenResult` |
| `toolbox cert deploy --domain X --cert B64 --ca-cert B64 --json` | 部署证书 | `{}` |
| `toolbox cert list --json` | 列出证书 | `[]CertInfo` |
| `toolbox cert info --domain X --json` | 证书详情 | `CertInfo` |
| `toolbox cert delete --domain X --json` | 删除证书 | `{}` |
| `toolbox trust install --ca-cert B64 --json` | 安装根证书 | `{}` |
| `toolbox trust check --ca-fingerprint X --json` | 检查信任 | `TrustResult` |

---

## 9. Tauri invoke 命令规范

### 9.1 命令列表

| 命令名 | 参数 | 返回 | 说明 |
|--------|------|------|------|
| `toolbox_ca_generate` | — | `CaInfo` | 生成本地 CA |
| `toolbox_ca_info` | — | `Option<CaInfo>` | 获取 CA 信息 |
| `toolbox_ca_export` | — | `String` | 导出根证书 PEM |
| `toolbox_ca_regenerate` | — | `CaInfo` | 重新生成 CA |
| `toolbox_cert_sign` | `connection, domain, ips, days` | `CertSignResult` | 签发证书 |
| `toolbox_nginx_install` | `connection` | `NginxStatus` | 远程安装 nginx |
| `toolbox_nginx_control` | `connection, action` | `NginxStatus` | 远程启停 |
| `toolbox_nginx_status` | `connection` | `NginxStatus` | 远程状态 |
| `toolbox_website_create` | `connection, request` | `WebsiteInfo` | 创建网站 |
| `toolbox_website_list` | `connection` | `Vec<WebsiteInfo>` | 列出网站 |
| `toolbox_website_delete` | `connection, domain` | `()` | 删除网站 |
| `toolbox_trust_install` | `connection, ca_cert` | `()` | 下发根证书，不使用 sudo |
| `toolbox_trust_check` | `connection` | `TrustResult` | 检查信任状态 |

### 9.2 命令实现模板

```rust
// 所有远程命令遵循此模式:
// 1. SSH 连接到远程服务器
// 2. 检查当前连接已启用 installStarSshHelper，否则返回明确错误
// 3. 执行 helper 命令
// 4. 解析 JSON 输出
// 5. 断开连接，返回结果

#[tauri::command]
async fn toolbox_nginx_status(
    connection: ConnectionConfig,
) -> Result<NginxStatus, String> {
    let params = SshConnectionParams::from(&connection);
    let session = connect_authenticated(&params).await?;
    // 调用前已由命令入口确认 helper 可用；未启用 helper 时前端展示引导提示
    // 执行命令
    let output = exec_command(
        &session,
        &format!("{HELPER} toolbox nginx status --json"),
        HELPER_TIMEOUT,
    ).await?;
    disconnect(&session).await;
    // 解析 JSON
    serde_json::from_str(output.stdout.trim())
        .map_err(|e| format!("parse nginx status: {e}"))
}
```

---

## 10. 文件布局

### 10.1 Go helper 新增文件

```
helper/
├── toolbox/
│   ├── main.go          # toolbox 命令入口 + 路由
│   ├── nginx.go         # nginx 安装/启停/模板
│   ├── nginx_conf.go    # nginx 配置模板渲染
│   ├── cert.go          # 证书 CSR 生成/部署
│   ├── trust.go         # 信任安装 (各 OS 适配)
│   └── website.go       # 网站配置管理
```

helper 不包含 nginx 二进制，也不负责本地 CA 私钥生成或签名。

### 10.2 Rust 新增文件

```
src-tauri/
├── resources/
│   ├── nginx-linux-amd64 # Tauri 打包资源，按需上传远程
│   └── nginx-linux-arm64
└── src/
    ├── toolbox/
    │   ├── mod.rs       # 模块入口
    │   ├── ca.rs        # CA 本地生成/签名逻辑
    │   ├── commands.rs  # Tauri 命令 (封装 SSH + helper 调用)
    │   └── models.rs    # 工具箱专用模型 (或合并到 models.rs)
    └── lib.rs           # 注册 toolbox 模块 + 命令
```

### 10.3 React 新增文件

```
src/
├── components/
│   ├── ToolboxPanel.tsx         # 工具箱主面板
│   ├── toolbox/
│   │   ├── CaManager.tsx        # CA 管理区
│   │   ├── NginxManager.tsx     # nginx 管理区
│   │   ├── WebsiteList.tsx      # 网站列表
│   │   ├── WebsiteForm.tsx      # 网站创建/编辑表单
│   │   ├── CertManager.tsx      # 证书管理区
│   │   ├── CertIssueModal.tsx   # 签发证书弹窗
│   │   └── TrustManager.tsx     # 信任状态区
│   └── ToolboxPanel.css
└── types.ts                     # 扩展工具箱类型
```

### 10.4 本地存储目录 (Tauri app data)

```
{app_data_dir}/
├── <connection-id>.json   # 连接配置 (现有，参与同步)
├── _groups.json           # 连接分组 (现有，参与同步)
├── ca/
│   ├── ca.key             # CA 私钥 (600, 参与加密同步)
│   └── ca.crt             # CA 根证书 (644, 参与加密同步)
└── issued/                # 已签发证书记录 (参与加密同步)
    ├── api.example.com.json
    └── admin.example.com.json
```

### 10.5 远程服务器目录 (per server)

```
~/.cache/star-ssh/
├── star-ssh-helper        # 现有 helper
├── nginx/
│   ├── sbin/nginx         # nginx 二进制 (700)
│   ├── conf/
│   │   ├── nginx.conf     # 主配置
│   │   └── conf.d/
│   │       ├── api.example.com.conf
│   │       └── admin.example.com.conf
│   ├── logs/
│   │   ├── access.log
│   │   └── error.log
│   └── run/
│       └── nginx.pid
└── certs/
    ├── api.example.com/
    │   ├── server.crt     # 服务端证书
    │   ├── server.key     # 服务端私钥
    │   └── ca.crt         # CA 根证书 (用于验证链)
    └── admin.example.com/
        └── ...
```

---

## 11. 安全设计

### 11.1 密钥保护

| 密钥 | 存储位置 | 权限 | 是否离开本地 |
|------|---------|------|-------------|
| `ca.key` | 用户 Tauri app data | 600 | 明文永不离开本地；可进入端到端加密同步包 |
| `ca.crt` | 本地 + 信任下发到远端 | 644 | 是 (信任下发) |
| `server.key` | 远端 `~/.cache/star-ssh/certs/` | 600 | 在远端生成，不上传本地 |
| `server.crt` | 本地签发后上传远端 | 644 | 是 (部署到远端) |

### 11.2 签发安全措施

- CSR 中的域名/IP 必须与用户请求一致，服务端验证
- 证书有效期默认 365 天，最多不超过 CA 有效期
- 每次签发记录序列号和部署目标，写入本地 `issued/`，并参与加密同步
- 首版不为 ca.key 添加额外本地密码保护

### 11.3 运行时安全

- helper 以当前 SSH 用户权限运行，不使用 sudo
- nginx 监听端口 > 1024，无需 root
- nginx worker 进程以用户权限运行
- 证书目录权限 700，仅当前用户可读
- 信任下发默认当前 SSH 用户具备系统信任区写入权限；无权限时返回错误，不尝试 sudo 提权

---

## 12. 实施计划

### Phase 1: 基础设施 (4-5 天)

| 任务 | 时间 | 产出 |
|------|------|------|
| Go helper toolbox 框架搭建 | 0.5 天 | 命令行路由 + JSON 输出框架 |
| helper nginx install / status / start / stop | 2 天 | nginx 管理完整实现 |
| Tauri nginx 资源打包与上传 | 1 天 | Tauri resources 放置 nginx，并在安装时 SFTP 上传 |
| Rust CA 生成命令 (纯本地) | 1 天 | `toolbox_ca_generate` 等 |
| Rust 远程命令封装 (SSH → helper) | 0.5 天 | nginx install/status/control |

### Phase 2: 网站 + 证书 (4-5 天)

| 任务 | 时间 | 产出 |
|------|------|------|
| helper website create/list/delete | 1.5 天 | nginx 配置模板 + CRUD |
| helper cert csr-gen + deploy | 1 天 | CSR 生成 + 证书部署 |
| Rust cert_sign 命令 (远程 CSR → 本地签名 → 上传) | 1.5 天 | 完整签发流程 |
| helper trust install (OS 适配) | 1 天 | 信任下发 |

### Phase 3: 前端 (4-5 天)

| 任务 | 时间 | 产出 |
|------|------|------|
| ToolboxPanel 主面板框架 | 1 天 | Tab 入口 + 状态管理 |
| NginxManager + WebsiteList | 1.5 天 | nginx 状态 + 网站 CRUD UI |
| CaManager + CertManager | 1 天 | CA 状态 + 签发证书 UI |
| TrustManager | 0.5 天 | 信任状态列表 |
| 样式 + 交互打磨 | 1 天 | 暗色主题适配 |

### Phase 4: 测试 + 文档 (2-3 天)

| 任务 | 时间 | 产出 |
|------|------|------|
| 多发行版测试 (Ubuntu/CentOS/Alpine) | 1 天 | 兼容性报告 |
| 端口冲突 + 边缘场景测试 | 0.5 天 | 边界用例覆盖 |
| 用户文档 | 0.5 天 | 使用说明 |
| Bug 修复 | 1 天 | Review 产出 |

**总工期: 14-18 天**

---

## 13. 附录：场景矩阵

### 13.1 Nginx 安装场景

| 场景 | 检测条件 | 处理策略 |
|------|---------|---------|
| 无 nginx | `which nginx` 无输出 | 正常安装到隔离目录 |
| 系统 nginx (apt/yum 安装) | `/usr/sbin/nginx` 存在 | 不冲突，独立端口即可 |
| 宝塔 nginx | `/www/server/nginx/sbin/nginx` 存在 | 不冲突，独立端口即可 |
| 1Panel OpenResty | `/opt/1panel/apps/openresty/` 存在 | 不冲突，独立端口即可 |
| 端口冲突 | `ss -tlnp \| grep :PORT` | 提示用户换端口 |

### 13.2 信任下发场景

| OS | 命令 | 权限要求 |
|-----|------|-------------|
| Ubuntu 20.04+ | `cp ca.crt /usr/local/share/ca-certificates/; update-ca-certificates` | 当前 SSH 用户需具备执行权限 |
| CentOS 7/8/9 | `cp ca.crt /etc/pki/ca-trust/source/anchors/; update-ca-trust` | 当前 SSH 用户需具备执行权限 |
| Debian 11/12 | 同 Ubuntu | 当前 SSH 用户需具备执行权限 |
| Alpine 3.x | `cp ca.crt /usr/local/share/ca-certificates/; update-ca-certificates` | 当前 SSH 用户需具备执行权限 |
| Arch | `cp ca.crt /etc/ca-certificates/trust-source/anchors/; trust extract-compat` | 当前 SSH 用户需具备执行权限 |

> 注意: 首版不处理 sudo。helper 直接执行上述命令；如果权限不足，返回错误并由 UI 提示用户切换到具备权限的 SSH 用户。

---

## 附录 B: 与 ACME 自动证书的关系

本工具箱是后续 ACME 功能的基础：

```
        ┌──────────────┐
        │   (本需求)     │
        │   工具箱       │
        │              │
        │ • CA 体系    │ ← 内网/开发环境
        │ • nginx 部署 │
        │ • 自签证书   │
        │ • 网站管理   │
        └──────┬───────┘
               │ 共用证书目录 + nginx 管理
               │
        ┌──────▼───────┐
        │  (后续需求)    │
        │  ACME 自动证书 │
        │              │
        │ • Let's Encrypt│ ← 公网生产环境
        │ • DNS-01 验证 │
        │ • HTTP-01 验证 │
        │ • 自动续期    │
        └──────────────┘
```

两阶段共用同一套:
- nginx 配置管理
- 证书目录结构 (`~/.cache/star-ssh/certs/`)
- 网站反向代理模板
- 前端面板框架

---

**文档结束。**
