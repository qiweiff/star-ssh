# StarSSH Nginx 切流命令

部署工作流可以通过 `star-ssh-helper` 查询或替换 StarSSH 自带 Nginx 的 upstream 后端列表。站点继续使用固定的 upstream 名称，发布时由工作流更新后端地址。

## 接入条件

- 在承载流量的 Linux 服务器上执行。命令操作本机的 StarSSH Nginx。多台源站各自执行。
- 以下接口适用于 Helper schema `112`。默认安装路径是 `/var/lib/star-ssh/star-ssh-helper`。部署账号需要有权限写入实例配置目录并重载该 Nginx。
- 部署切流时先启动 StarSSH Nginx。创建组后，可在网站配置的「基础」选择该负载均衡组，或填写 `http://example_gateway`，生成 `proxy_pass http://example_gateway;`。首次接入时，先用当前运行的后端创建 upstream，再保存引用它的站点。
- 如果已有同名的手写 upstream，先迁移到未被占用的名称，或在接管时移除旧定义。重复定义会导致 Nginx 校验失败。

```sh
helper=/var/lib/star-ssh/star-ssh-helper
"$helper" version --json
```

## 查询 upstream

```sh
"$helper" site-certs nginx upstream list
"$helper" site-certs nginx upstream status --name example_gateway
```

`--name` 为必填项。名称以小写字母开头，最多 63 个字符，可使用小写字母、数字、下划线和连字符。

已配置的 upstream 会返回以下字段。

```json
{
  "name": "example_gateway",
  "exists": true,
  "revision": "e95c1786da722ceb848fce610aac6672",
  "algorithm": "least_conn",
  "servers": ["127.0.0.1:47003,2", "127.0.0.1:47004"]
}
```

`list` 返回所有托管组的数组。`status` 找不到对应的托管配置时，返回 `exists: false`、`revision: "absent"` 和 `servers: []`，退出码仍为 `0`。这两个命令读取磁盘配置，入口是否已切流以请求探测结果为准。

## 替换后端列表

```sh
"$helper" site-certs nginx upstream apply \
  --name example_gateway \
  --algorithm least_conn \
  --server 127.0.0.1:47005,2 \
  --server 127.0.0.1:47006 \
  --expected-revision e95c1786da722ceb848fce610aac6672
```

| 参数 | 用法 |
| --- | --- |
| `--name NAME` | 必填，规则与 `status` 相同。 |
| `--server HOST:PORT[,WEIGHT]` | 至少传一次。支持 IPv4、带方括号的 IPv6 和主机名。端口和权重取 1–65535，省略权重时默认为 1。重复传参可指定多个节点，传入的完整列表会替换旧列表，地址不能重复。 |
| `--algorithm METHOD` | 可选。`round_robin` 为轮询，`least_conn` 为最少连接，`ip_hash` 为 IP 哈希。省略时保留现有算法，新组默认轮询。 |
| `--expected-revision REVISION` | 可选，工作流应传入 `status` 读到的配置版本。版本冲突时操作失败，配置保持原样。首次创建可传 `absent`。 |
| `--allow-stopped` | 可选。允许 Nginx 停止时校验并保存，响应的 `reloadRequested` 为 `false`。部署切流可省略此项来要求 Nginx 已启动。 |
| `--json` | 所有子命令均可省略。成功时标准输出始终是 JSON。 |

Helper 使用与站点保存、证书部署共用的配置锁。它先校验候选配置，再原子替换独立的 upstream 文件并请求平滑重载。校验失败时保留原文件。重载命令失败时尝试恢复原文件，恢复失败也会报告到标准错误。

```json
{
  "previous": {
    "name": "example_gateway",
    "exists": true,
    "revision": "e95c1786da722ceb848fce610aac6672",
    "algorithm": "least_conn",
    "servers": ["127.0.0.1:47003,2", "127.0.0.1:47004"]
  },
  "current": {
    "name": "example_gateway",
    "exists": true,
    "revision": "6b45367514487992b856f9289f5d4900",
    "algorithm": "least_conn",
    "servers": ["127.0.0.1:47005,2", "127.0.0.1:47006"]
  },
  "nginxPid": 1423,
  "reloadRequested": true
}
```

`previous` 和 `current` 分别是操作前后的磁盘配置。`nginxPid` 是此次操作对应的 Nginx master PID。`reloadRequested: true` 表示重载命令已成功返回。算法和后端都相同时，版本保持原样，运行中的实例仍会请求重载。

| 退出码 | 含义 |
| --- | --- |
| `0` | 命令成功，标准输出为 JSON。 |
| `1` | 执行失败，原因见标准错误。例如版本冲突、Nginx 未运行、配置校验或重载失败。 |
| `2` | 子命令或参数有误，原因见标准错误。 |

## 删除负载均衡组

```sh
"$helper" site-certs nginx upstream delete \
  --name example_gateway \
  --expected-revision 6b45367514487992b856f9289f5d4900
```

删除前先把引用该组的站点改到其他后端。Helper 会检查站点引用并校验移除后的配置，运行中的实例会平滑重载。响应的 `current.exists` 为 `false`。

## 发布与回滚

1. 在空闲端口启动新版，等待该端口的 `/readyz` 通过。
2. 读出当前 upstream 的 `revision`，调用 `apply` 并保存返回的 JSON。
3. 通过实际站点入口发起新请求，检查响应中的版本或构建号。可以使用业务的版本接口或响应头。直接探测新端口只能验证新版就绪。
4. 入口验证通过后，等待旧实例上的 SSE 等在途请求完成，再停止旧实例并释放端口。验证失败时保留旧实例，使用它的后端列表回滚。

以下示例用 Bash 和 `jq` 记录切流结果。`change_file` 应放在后续验证或回滚步骤可以读取的位置。

```bash
set -euo pipefail

helper=/var/lib/star-ssh/star-ssh-helper
upstream=example_gateway
change_file=./nginx-upstream-change.json

before=$("$helper" site-certs nginx upstream status --name "$upstream")
revision=$(jq -er '.revision' <<<"$before")
change=$("$helper" site-certs nginx upstream apply \
  --name "$upstream" \
  --expected-revision "$revision" \
  --server 127.0.0.1:47005)
printf '%s\n' "$change" >"$change_file"
```

入口验证失败后，使用同一次 `apply` 的 `previous.servers` 和 `current.revision`。若另一轮发布已经更新了配置，旧流程的回滚会因版本冲突而失败。遇到冲突应重新查询状态，确认当前版本后再决定下一步。

```bash
set -euo pipefail

helper=/var/lib/star-ssh/star-ssh-helper
change_file=./nginx-upstream-change.json
upstream=$(jq -er '.current.name' "$change_file")
revision=$(jq -er '.current.revision' "$change_file")
previous_servers=$(jq -er '.previous | select(.exists) | .servers[]' "$change_file")
previous_algorithm=$(jq -er '.previous.algorithm' "$change_file")
server_args=()
while IFS= read -r server; do
  server_args+=(--server "$server")
done <<<"$previous_servers"

"$helper" site-certs nginx upstream apply \
  --name "$upstream" \
  --expected-revision "$revision" \
  --algorithm "$previous_algorithm" \
  "${server_args[@]}"
```

回滚后再从站点入口确认旧版已接流。首次创建时没有旧列表可回滚，因此应先用在运版本建立基线。若调用超时或响应丢失，先查 `status` 并探测入口，再决定重试或回滚。
