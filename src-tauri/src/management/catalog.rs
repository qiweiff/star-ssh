use super::*;
use serde_json::Map;

#[derive(Copy, Clone, Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub(super) enum Kind {
    Read,
    Routine,
    Review,
    Private,
}
use Kind::*;
#[derive(Copy, Clone, Serialize)]
pub(super) struct Action {
    pub name: &'static str,
    pub label: &'static str,
    pub kind: Kind,
    pub fields: &'static str,
    pub helper: bool,
}
impl Action {
    // Keep desktop-only actions out of the server catalog, including mode Full.
    pub fn local_scope(self) -> Option<local_id::LocalMcpScope> {
        use local_id::LocalMcpScope::*;
        Some(match module(self.name) {
            "connection" | "group" => Connections,
            "key" => Keys,
            "script" if self.name != "script.run" => Scripts,
            "ca" if matches!(
                self.name,
                "ca.list" | "ca.create" | "ca.import" | "ca.export"
            ) =>
            {
                Ca
            }
            "sync" => Sync,
            "preferences" => Preferences,
            "desktop" => Desktop,
            _ => return None,
        })
    }

    // These operations require a server and a local approval, never a local ID.
    pub fn selection(self) -> Option<(&'static str, bool)> {
        match self.name {
            "script.run" => Some(("script", true)),
            "ssh.installKey" => Some(("key", true)),
            "ssh.verifyKey" | "ssh.revokeKey" | "ssh.passwordPolicy" | "ssh.enableKey" => {
                Some(("key", false))
            }
            "ca.trust.check" | "ca.trust.install" | "cert.self" => Some(("ca", true)),
            _ => None,
        }
    }

    pub fn selection_for(self, preview: &Value) -> Option<(&'static str, bool)> {
        let (kind, required) = self.selection()?;
        Some((kind, required || preview["requiresKeySelection"] == true))
    }
    pub fn uses_local_input(self) -> bool {
        self.selection().is_some() || matches!(self.name, "file.upload" | "file.download")
    }
    pub fn read(self) -> bool {
        self.kind == Read
    }
    pub fn approval(self) -> bool {
        matches!(self.kind, Review | Private)
    }
    pub fn validate(&self, args: &Value) -> Result<(), String> {
        let object = args.as_object().ok_or("args 必须是对象")?;
        if args.to_string().len() > 96 * 1024 {
            return Err("单次参数超过 96 KiB，请分段处理".into());
        }
        let mut names = Vec::new();
        for field in self.fields.split_whitespace() {
            let (key, ty) = field.split_once(':').unwrap_or((field, "string"));
            let k = key.trim_end_matches('?');
            names.push(k);
            let Some(v) = object.get(k) else {
                if k == key {
                    return Err(format!("缺少参数 {k}"));
                }
                continue;
            };
            let valid = match ty {
                "bool" => v.is_boolean(),
                "hour" => v.as_i64().is_some_and(|h| (-1..=23).contains(&h)),
                "u32" => v.as_u64().is_some_and(|n| n <= u32::MAX as u64),
                "port" => v.as_u64().is_some_and(|n| (1..=65535).contains(&n)),
                "object" => v.is_object(),
                "strings" => v
                    .as_array()
                    .is_some_and(|a| a.len() <= 128 && a.iter().all(Value::is_string)),
                "text" => v.is_string(),
                "string" => v.as_str().is_some_and(|s| {
                    !s.trim().is_empty() && s.len() <= 4096 && !s.chars().any(char::is_control)
                }),
                allowed => v
                    .as_str()
                    .is_some_and(|s| allowed.split('|').any(|e| e == s)),
            };
            if !valid {
                return Err(format!("参数 {k} 要求 {ty}"));
            }
        }
        if object.keys().any(|k| !names.contains(&k.as_str())) {
            return Err("参数不在操作定义中，请先用 starssh_actions 查看字段".into());
        }
        Ok(())
    }
}
macro_rules! actions {
    ($($name:literal,$label:literal,$kind:ident,$helper:literal,$fields:literal;)*)=>{
        pub(super) const ACTIONS:&[Action]=&[$(Action{name:$name,label:$label,kind:$kind,helper:$helper,fields:$fields},)*];
    }
}
actions! {
"process.list","查看进程",Read,true,"";
"process.signal","向指定进程发信号",Review,true,"pid:u32 signal:TERM|KILL|HUP|INT";
"environment.keys","查看环境变量名称",Read,false,"";
"server.directory","查询远端数据目录",Read,false,"";
"server.migrate","设置或迁移远端数据目录",Review,false,"path";
"tmux.list","查看Tmux会话和窗口",Read,false,"";
"tmux.create","新建Tmux会话",Review,false,"name";
"tmux.window.create","新建Tmux窗口",Review,false,"session:u32 windowName command?:text";
"tmux.window.select","切换Tmux窗口",Review,false,"session:u32 window:u32";
"tmux.window.rename","重命名Tmux窗口",Review,false,"session:u32 window:u32 name";
"tmux.window.close","关闭Tmux窗口",Review,false,"session:u32 window:u32";
"cron.status","检查定时任务服务",Read,false,"";
"cron.list","查看定时任务时间和版本",Read,false,"";
"cron.saveUser","修改用户定时任务",Review,false,"user expectedRevision content:text";
"cron.saveFile","修改系统定时任务",Review,false,"path expectedRevision content:text";
"file.list","查看远端文件列表",Review,false,"path offset?:u32";
"file.read","允许AI读取指定文本片段",Review,false,"path offset?:u32 length?:u32";
"file.write","保存远端文本",Review,false,"path expectedRevision content:text";
"file.create","新建远端文件或目录",Review,false,"path isDirectory:bool";
"file.copy","复制远端文件",Review,false,"sourcePath targetPath overwrite:bool";
"file.rename","移动远端文件",Review,false,"oldPath newPath overwrite:bool";
"file.permissions","查看文件权限",Review,false,"path";
"file.chmod","修改远端文件权限",Review,false,"path permissions ownerUid?:u32 recursive:bool";
"file.delete","永久删除远端文件或目录",Review,false,"path isDirectory:bool";
"file.upload","选择本机文件上传",Private,false,"remotePath";
"file.download","选择本机保存位置下载",Private,false,"remotePath";
"hosts.list","查看服务器hosts",Review,false,"";
"hosts.save","更新服务器hosts",Review,false,"expectedRevision content:text";
"ssh.policy","查看当前账号登录策略",Read,false,"";
"ssh.rules","核对SSH登录规则",Review,false,"";
"ssh.authorized","查看服务器公钥授权",Read,false,"";
"ssh.installKey","安装本机公钥",Review,false,"repair?:bool";
"ssh.verifyKey","用本机密钥验证登录",Private,false,"";
"ssh.revokeKey","撤销公钥授权",Private,false,"path fingerprint";
"ssh.passwordPolicy","修改密码登录策略",Private,false,"disable:bool";
"ssh.enableKey","启用公钥登录",Private,false,"mode:account|allowlist revision addresses?:strings";
"key.list","查看本机密钥库摘要",Review,false,"";
"key.generate","本机生成SSH密钥",Private,false,"name";
"key.export","导出密钥到本机",Private,false,"id public:bool";
"key.delete","删除本机密钥",Review,false,"id";
"script.list","查询本机脚本库摘要",Review,false,"";
"script.save","创建或修改脚本",Review,false,"name content:text description?:text id? expectedRevision?";
"script.delete","删除脚本",Review,false,"id expectedRevision";
"script.order","调整脚本顺序",Review,false,"ids:strings expectedRevision";
"script.run","在目标执行已核对脚本",Review,false,"";
"connection.list","查看本机连接摘要和分组",Review,false,"";
"connection.create","新增本机连接",Private,false,"name host port:port username groups:strings authType:password|privateKey";
"connection.edit","更改连接名称或分组",Review,false,"id expectedRevision name? groups?:strings notes?:text";
"connection.import","从本机文件导入连接",Private,false,"";
"connection.export","导出明文连接到本机",Private,false,"id";
"connection.delete","删除本机连接",Review,false,"id expectedRevision";
"connection.move","在分组内移动连接",Review,false,"id target:object";
"group.list","查看本机分组",Review,false,"";
"group.save","新建或排序分组",Review,false,"groups:strings expected:strings";
"group.rename","重命名分组",Review,false,"oldName newName";
"group.delete","删除分组",Review,false,"group";
"sync.status","查看配置同步状态",Review,false,"";
"sync.run","同步本机配置",Review,false,"";
"sync.history","查询同步历史",Review,false,"";
"sync.restore","恢复同步历史版本",Review,false,"revision:u32";
"sync.inspect","查询冲突版本",Review,false,"id";
"sync.resolve","解决同步冲突",Review,false,"id version useSaved:bool";
"preferences.get","查看偏好设置",Review,false,"";
"preferences.set","修改偏好设置",Review,false,"name:restoreWorkspaceOnStartup|notifyAiAuthentication|reduceAiConfirmations|allowAiSshFallback|autoConfirmSyncedHostKeys|autoConfirmNewAiHostKeys|autoDownloadUpdates|notifyAppUpdates enabled:bool";
"desktop.version","查询StarSSH版本",Review,false,"";
"desktop.update","检查并准备StarSSH更新",Review,false,"";
"desktop.open","在桌面继续设置或授权",Review,false,"section:connections|keys|sync|mcp|scripts|preferences|about";
"desktop.exit","在桌面确认退出",Review,false,"";
"desktop.install","在桌面确认安装已准备的更新",Review,false,"version";
"terminal.run","执行单次远端命令并返回摘要",Review,false,"command:text";
"nginx.status","查询Nginx状态",Read,true,"";
"nginx.versions","查询Nginx发行版本",Read,true,"kind:official|starssh";
"nginx.install","安装或切换Nginx版本",Review,true,"choice:object";
"nginx.control","管理Nginx服务",Review,true,"action:start|stop|restart|reload|validate-reload|enable-boot|disable-boot|uninstall";
"nginx.upstream.list","上游列表",Read,true,"";
"nginx.upstream.save","更新上游",Review,true,"name algorithm servers:strings expectedRevision:text";
"nginx.upstream.delete","删除上游",Review,true,"name expectedRevision";
"website.list","网站列表",Read,true,"";
"website.save","新建或修改网站",Review,true,"name domains:strings type target:text backendMode?:text backendProtocol?:text dockerNetwork?:text staticRoot?:text httpEnabled:bool httpPort?:port httpsEnabled:bool httpsPort:port nginxOptions?:object certDir?:text certPath?:text keyPath?:text expectedRevision? forceConfig?:bool";
"website.delete","删除网站",Review,true,"name expectedRevision";
"website.reset","重置网站配置",Review,true,"name expectedRevision";
"website.repair","修复网站证书引用",Review,true,"websites:strings expectedRevisions:object missingPath certDir certPath keyPath";
"website.dockerPorts","查询容器端口",Read,true,"container dockerNetwork:text";
"website.probe","探测网站后端",Review,true,"target backendProtocol? httpTarget:bool dockerNetwork?";
"ca.list","查询本机CA",Review,false,"";
"ca.create","生成本机CA",Review,false,"commonName?";
"ca.import","导入本机CA",Private,false,"";
"ca.export","导出本机CA公钥证书",Private,false,"caId";
"ca.trust.check","检查服务器CA信任",Review,true,"";
"ca.trust.install","将CA安装到服务器信任库",Review,true,"";
"cert.list","证书列表",Read,true,"";
"cert.status","检查证书文件",Read,true,"id";
"cert.issue","申请或继续验证公网证书",Review,true,"name domains:strings ca method:http|dns|manual keyType?:EC256|EC384|RSA2048|RSA3072|RSA4096 acmeAccountId? dnsAccountId? autoRenewEnabled?:bool renewBeforeDays?:u32 httpPort?:port orderId? directories?:strings script?:text";
"cert.origin","申请Cloudflare源站证书",Private,true,"name domains:strings directories?:strings script?:text";
"cert.self","签发自建CA证书",Review,true,"name hosts:strings previousCaCertPath?";
"cert.external","引用服务器上已有证书",Review,true,"name certPath keyPath";
"cert.autoRenew","保存自动续期",Review,true,"id enabled:bool renewBeforeDays:u32 httpPort:port";
"cert.deleteRecord","删除证书记录并保留文件",Review,true,"id";
"cert.deleteRemote","永久删除远端证书文件",Review,true,"id";
"cert.account.list","查询ACME和DNS账号",Read,true,"";
"cert.account.save","新建或更新ACME和DNS账号",Private,true,"name kind provider id?";
"cert.account.delete","删除证书账号",Review,true,"id";
"cert.token.verify","校验Cloudflare授权",Private,true,"name method:dns|origin domains:strings";
"cluster.list","查询集群成员和证书分发状态",Read,true,"";
"cluster.catalog","查询集群可用证书与DNS账户",Read,true,"id revision:u32";
"cluster.create","创建集群",Review,true,"name nodeName host port:port username";
"cluster.add","配对并添加集群成员",Review,true,"id revision:u32 memberId memberServerId? nodeName host port:port";
"cluster.remove","移除集群成员",Review,true,"id revision:u32 target";
"cluster.rename","修改集群名称",Review,true,"id revision:u32 name";
"cluster.user","授予或调整集群用户权限",Review,true,"id revision:u32 name publicKey role:viewer|operator|admin";
"cluster.revoke","撤销集群用户权限",Review,true,"id revision:u32 name publicKey role:viewer|operator|admin";
"cluster.share","向选定节点分发证书私钥",Review,true,"id revision:u32 name targets:strings";
"cluster.unshare","停止证书分发",Review,true,"id revision:u32 name";
"cluster.renew","续期并重新分发证书",Review,true,"id revision:u32 name";
"cluster.grantDNS","修改集群签发域名授权",Review,true,"id revision:u32 domains:strings dnsAccount:text";
"cluster.issue","集群签发并分发证书",Review,true,"id revision:u32 domains:strings dnsAccount name targets:strings renewDays:u32";
"cluster.sync","同步集群配置和重试分发",Review,true,"id revision:u32";
"cluster.disconnect","断开本机或解散集群",Review,true,"id revision:u32";
"docker.dashboard","Docker概览",Read,true,"";
"docker.engine.status","检查Docker引擎",Read,true,"";
"docker.engine.versions","Docker可安装版本",Read,true,"";
"docker.engine.install","安装Docker与插件",Review,true,"version:text dataRoot:text mirrors:strings boot:bool";
"docker.engine.compose","安装Compose插件",Review,true,"";
"docker.engine.start","启动Docker服务",Review,true,"";
"docker.container.list","容器列表",Read,true,"includeStats?:bool";
"docker.container.inspect","容器详情",Read,true,"name";
"docker.container.logs","查看容器日志摘要",Review,true,"name tail:u32";
"docker.container.control","容器操作",Review,true,"name action:start|stop|restart|pause|unpause|kill";
"docker.container.delete","删除容器",Review,true,"name force:bool";
"docker.container.run","运行新容器",Review,true,"container:object";
"docker.image.list","镜像列表",Read,true,"";
"docker.image.delete","删除镜像",Review,true,"reference force:bool";
"docker.image.pull","拉取镜像",Review,true,"reference";
"docker.image.prune","清理悬空镜像",Review,true,"";
"docker.compose.list","Compose项目列表",Read,true,"";
"docker.compose.ps","查询Compose服务",Read,true,"configFiles?:text project";
"docker.compose.logs","查看Compose日志摘要",Review,true,"configFiles?:text project tail:u32";
"docker.compose.control","管理Compose项目或服务",Review,true,"configFiles?:text project service?:text action:stop|restart|kill|pause|unpause|up|down|recreate";
"docker.system.df","Docker空间使用",Read,true,"";
"docker.prune","清理未使用的Docker资源",Review,true,"kind:image|container|network|system";
"docker.network.list","容器网络列表",Read,true,"";
"docker.network.inspect","查询网络详情",Read,true,"name";
"docker.network.create","创建容器网络",Review,true,"network:object";
"docker.network.delete","删除网络",Review,true,"name";
"docker.network.connect","连接网络",Review,true,"network container";
"docker.network.disconnect","断开网络",Review,true,"network container";
"docker.volume.list","数据卷列表",Read,true,"";
"docker.volume.inspect","查询数据卷",Read,true,"name";
"docker.volume.create","创建数据卷",Review,true,"name driver";
"docker.volume.delete","永久删除非商店数据卷",Review,true,"name";
"program.list","受管程序列表",Read,true,"";
"program.create","新建受管程序",Review,true,"name command:text workingDirectory note?:text";
"program.update","修改受管程序",Review,true,"id name command:text workingDirectory note?:text";
"program.start","启动受管程序",Routine,true,"id";
"program.stop","停止受管程序",Routine,true,"id";
"program.restart","重启受管程序",Routine,true,"id";
"program.delete","删除受管程序",Review,true,"id";
"program.logs","查看程序日志摘要",Review,true,"id";
"forward.list","端口转发列表",Read,false,"";
"forward.create","创建端口转发",Review,false,"forwardType:local|remote listenAddr targetAddr";
"forward.enable","启用端口转发",Review,false,"id";
"forward.disable","停止端口转发",Review,false,"id";
"forward.delete","删除端口转发",Review,false,"id";
"store.catalog","查询已验签应用目录",Read,false,"refresh?:bool";
"store.install","安装或升级原生应用",Review,true,"id revision:u32 version arch expected:text";
"store.status","原生应用状态",Read,true,"id";
"store.uninstall","卸载原生应用",Review,true,"id";
"store.start","启动原生服务",Review,true,"id service";
"store.stop","停止原生服务",Review,true,"id service";
"store.restart","重启原生服务",Review,true,"id service";
"store.enable","原生服务开机启动",Review,true,"id service";
"store.disable","关闭服务开机启动",Review,true,"id service";
"store.logs","查看原生服务日志摘要",Review,true,"id service";
"store.config","查询应用配置结构和版本",Read,true,"id service";
"store.patch","合并应用配置并校验后生效",Review,true,"id service expected patch:object";
"store.validate","验证应用配置",Review,true,"id service expected text:text";
"store.apply","应用完整配置",Review,true,"id service expected text:text";
"compose.redisConnect","安装或复用Redis并验证本机转发",Review,true,"revision:u32 remotePort:port localPort:port";
"compose.status","查询商店应用实例",Read,true,"id revision:u32";
"compose.install","安装Compose应用",Review,true,"id revision:u32 binding:object";
"compose.rebind","修改监听方式",Review,true,"id revision:u32 instance previous:object binding:object";
"compose.recover","恢复原监听设置",Review,true,"id revision:u32 instance rollback:object";
"compose.upgrade","更新受管 Compose 应用",Review,true,"id revision:u32 instance previous:object fromTag running:bool";
"compose.recoverUpgrade","恢复更新前的 Compose 版本",Review,true,"id revision:u32 instance pendingUpgrade:object";
"compose.start","启动Compose应用",Review,true,"id revision:u32 instance previous:object";
"compose.stop","停止Compose应用",Review,true,"id revision:u32 instance";
"compose.restart","重启Compose应用",Review,true,"id revision:u32 instance previous:object";
"compose.uninstall","卸载应用并保留数据",Review,true,"id revision:u32 instance";
"compose.deleteVolume","永久删除应用数据卷",Review,true,"id revision:u32 instance";
"compose.clearVolumeRecord","清除丢失的数据卷记录",Review,true,"id revision:u32 instance";
"compose.logs","查看应用日志摘要",Review,true,"id revision:u32 instance";
"database.overview","查看数据库与备份",Read,true,"id revision:u32 instance";
"database.rotate","轮换数据库密码",Review,true,"id revision:u32 instance";
"database.create","创建数据库",Review,true,"id revision:u32 instance name";
"database.drop","删除数据库",Review,true,"id revision:u32 instance name";
"database.grant","授权数据库用户",Review,true,"id revision:u32 instance name";
"database.revoke","撤销数据库授权",Review,true,"id revision:u32 instance name";
"database.backup","创建数据库备份",Review,true,"id revision:u32 instance name:text";
"database.restore","从备份恢复数据库",Review,true,"id revision:u32 instance name:text file";
"database.removeBackup","删除数据库备份",Review,true,"id revision:u32 instance file";
"database.schedule","设置定时备份",Review,true,"id revision:u32 instance hour:hour keep:u32";
"database.configure","更新数据库参数",Review,true,"id revision:u32 instance text:text expected";
"system.overview","查看服务器概览",Read,true,"details?:bool";
"helper.status","检查远端 helper 兼容性",Read,false,"";
"helper.prepare","安装或更新远端 helper",Review,false,"";
}
pub(super) fn get(name: &str) -> Result<Action, String> {
    ACTIONS
        .iter()
        .find(|a| a.name == name)
        .copied()
        .ok_or_else(|| "未知操作，请先调用 starssh_actions".to_owned())
}
fn requires(name: &str) -> &'static [&'static str] {
    match name {
        "store.install" => &["store.status", "store.catalog"],
        "compose.redisConnect" => &[
            "compose.status",
            "store.catalog",
            "forward.list",
            "compose.install",
            "forward.create",
        ],
        "store.status" | "store.catalog" | "compose.status" | "forward.list" | "cluster.list" => {
            &[]
        }
        _ => match module(name) {
            "store" => &["store.status"],
            "compose" | "database" => &["compose.status"],
            "forward" => &["forward.list"],
            "cluster" => &["cluster.list"],
            _ => &[],
        },
    }
}
pub(super) fn discover(search: &str) -> Value {
    let term = search.trim().to_lowercase();
    let actions: Vec<_> = ACTIONS
        .iter()
        .filter(|a| {
            a.name.to_ascii_lowercase().contains(&term) || a.label.to_lowercase().contains(&term)
        })
        .collect();
    let examples = [
        (
            "compose.redisConnect",
            json!({"revision":6,"remotePort":6379,"localPort":16379}),
        ),
        (
            "compose.install",
            json!({"id":"compose-redis","revision":6,"binding":{"mode":"local","port":6379}}),
        ),
        (
            "compose.upgrade",
            json!({"id":"compose-star-ssh-sync","revision":7,"instance":"0123456789abcdef0123456789abcdef","previous":{"mode":"none"},"fromTag":"v0.2.22","running":true}),
        ),
        (
            "docker.container.run",
            json!({"container":{"name":"web","image":"nginx:alpine","ports":["127.0.0.1:8080:80"],"env":[],"volumes":[]}}),
        ),
        (
            "docker.network.create",
            json!({"network":{"name":"demo","driver":"bridge"}}),
        ),
        (
            "forward.create",
            json!({"forwardType":"local","listenAddr":"127.0.0.1:16379","targetAddr":"127.0.0.1:6379"}),
        ),
    ];
    let relevant = |name: &str| actions.iter().any(|a| a.name == name);
    let examples: Map<_, _> = examples
        .into_iter()
        .filter(|(name, _)| relevant(name))
        .map(|(name, data)| (name.to_owned(), data))
        .collect();
    let actions: Vec<_> = actions
        .iter()
        .map(|a| {
            let mut v = json!(a);
            if let Some(scope) = a.local_scope() {
                v["target"] = json!("local");
                v["localScope"] = json!(scope);
            } else {
                v["target"] = json!("server");
                if let Some((kind, required)) = a.selection() {
                    v["desktopSelection"] = json!({"kind":kind,"required":required});
                }
            }
            v["requires"] = json!(requires(a.name));
            v
        })
        .collect();
    json!({"actions":actions,"examples":examples,"notes":"target=local 仅使用本机 MCP ID（starssh-local-），不传 serverId。按 localScope 授权，每次都要在本机确认。target=server 使用单台服务器或分组 ID，传输文件、安装公钥和运行指定脚本无需本机 ID。desktopSelection 表示用户审批时在本机选择的资源，不要自行传资源 ID。compose.redisConnect 需要已运行的 Docker 和 Compose、应用安装和转发权限。已有不匹配实例先用 compose.rebind。先用 store.catalog 的 refresh=true 获取目录版本，再查 compose.status。只在有 updateTag 时使用 compose.upgrade，fromTag 和 previous 分别取当前 tag 和 binding，健康运行时 running=true，已停止时为 false。若有 pendingUpgrade，核实操作已中断后原样传给 compose.recoverUpgrade。store.install 的 expected 为当前 version@state。store.patch 用配置 revision，按 JSON Merge Patch 合并，数组整体替换。database.configure 用 configRevision。Compose binding.mode 为 local/all/ip/none，除 none 均需 port，ip 需 ip。应用、转发和集群需保持 StarSSH 桌面端运行，不必手动连接服务器。forward.* 和 compose.redisConnect 由 MCP 在后台建立转发，关闭终端不会停止，使用完请按需停止或删除。inThisSession 表示当前授权持有的活动转发。自定义授权同时选择相应状态查询。","usage":"字段之间用空格分隔，? 表示可选，省略类型为字符串。read 用 starssh_query，其余用 starssh_plan 和 starssh_apply。以计划的 requiresApproval 和提交结果为准。waiting 需用户在桌面确认，queued 已自动同意，保持桌面运行并查询任务状态。helper=true 需已启用且版本兼容。"})
}
pub(super) fn project(v: &Value, fields: &str) -> Value {
    if let Some(a) = v.as_array() {
        return Value::Array(a.iter().map(|row| project(row, fields)).collect());
    }
    Value::Object(
        fields
            .split_whitespace()
            .filter_map(|k| {
                v.get(k)
                    .filter(|x| {
                        !x.is_object()
                            && x.as_array().is_none_or(|a| a.iter().all(Value::is_string))
                    })
                    .map(|x| (k.to_owned(), x.clone()))
            })
            .collect::<Map<_, _>>(),
    )
}
