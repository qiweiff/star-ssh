//! Recipes carry an engine name. Credentials, mounts and editable settings
//! are fixed by the helper, never by the catalog or renderer.
use super::*;
use compose::{Container, Driver};
use recipe::{Deployment, INVALID, Recipe};
use std::io::Seek;
const FILES_CHANGED: &str = "数据库凭据或配置文件缺失或已被修改，请在服务器上核对，原数据已保留";
pub(super) const REDIS: &str = r#"export REDISCLI_AUTH="$(cut -d ' ' -f 2 /run/starssh/access)"; "#;
pub(super) const MYSQL: &str = r#"export MYSQL_PWD="$(cat /run/starssh/access)"; "#;

pub(super) fn service(r: &Recipe, app: &mut Value) {
    app["volumes"] = json!([format!("data:{}",r.data_path),{"type":"bind","source":"./runtime","target":"/run/starssh","read_only":true,"bind":{"create_host_path":false}}]);
    let probe = match r.database.as_str() {
        "redis" => {
            app["command"] = json!(["redis-server", "/run/starssh/server.conf"]);
            json!([
                "CMD-SHELL",
                format!(
                    "{}redis-cli --raw ping | grep -qx PONG",
                    REDIS.replace('$', "$$")
                )
            ])
        }
        "mysql" => {
            app["environment"] =
                json!({"MYSQL_ROOT_PASSWORD_FILE":"/run/starssh/access","MYSQL_ROOT_HOST":"%"});
            app["command"] = json!(["mysqld", "--defaults-extra-file=/run/starssh/server.conf"]);
            json!([
                "CMD-SHELL",
                format!(
                    "{}mysql -uroot -h127.0.0.1 -e 'SELECT 1' >/dev/null",
                    MYSQL.replace('$', "$$")
                )
            ])
        }
        _ => {
            app["environment"] = json!({"POSTGRES_PASSWORD_FILE":"/run/starssh/access"});
            app["command"] = json!(["postgres", "-c", "config_file=/run/starssh/server.conf"]);
            json!([
                "CMD",
                "pg_isready",
                "-h",
                "127.0.0.1",
                "-U",
                "postgres",
                "-d",
                "postgres"
            ])
        }
    };
    app["healthcheck"] =
        json!({"test":probe,"interval":"10s","timeout":"5s","retries":5,"start_period":"60s"});
    app["stop_grace_period"] = json!("60s");
}
fn spec(engine: &str) -> (&'static str, &'static str, &'static Regex) {
    match engine {
        "redis" => (
            "include /run/starssh/access\ndir /data\nappendonly no\n",
            "maxmemory 0mb\nsave 60 1\n",
            re!(r"^maxmemory (0|[1-9][0-9]*)mb\nsave ([1-9][0-9]*) 1\n$"),
        ),
        "mysql" => (
            "[mysqld]\n",
            "max_connections=151\ninnodb_buffer_pool_size=128M\n",
            re!(r"^max_connections=([1-9][0-9]*)\ninnodb_buffer_pool_size=([1-9][0-9]*)M\n$"),
        ),
        _ => (
            "listen_addresses = '*'\n",
            "max_connections = 100\nshared_buffers = 128MB\n",
            re!(r"^max_connections = ([1-9][0-9]*)\nshared_buffers = ([1-9][0-9]*)MB\n$"),
        ),
    }
}
pub(super) fn valid_config(engine: &str, s: &str) -> bool {
    let Some(c) = spec(engine).2.captures(s) else {
        return false;
    };
    let (Ok(a), Ok(b)) = (c[1].parse::<u32>(), c[2].parse::<u32>()) else {
        return false;
    };
    if engine == "redis" {
        a <= 1048576 && (1..=86400).contains(&b)
    } else {
        (10..=10000).contains(&a) && (8..=1048576).contains(&b)
    }
}
fn access(engine: &str, key: &str) -> String {
    if engine == "redis" {
        format!("requirepass {key}\n")
    } else {
        format!("{key}\n")
    }
}
pub(super) fn files(dir: &Path, engine: &str, create: bool) -> Result<(String, String)> {
    let runtime = dir.join("runtime");
    private_program_directory(&runtime, create).map_err(|_| anyhow!(FILES_CHANGED))?;
    if create {
        fs::set_permissions(&runtime, Permissions::from_mode(0o755))?
    }
    let (prefix, default, _) = spec(engine);
    let read = |name: &str| -> Result<String> {
        let file = runtime.join(name);
        if create && !exists(&file)? {
            let data = if name == "access" {
                access(engine, &secret(24)?)
            } else {
                format!("{prefix}{default}")
            };
            atomic_write(&file, data.as_bytes(), 0o444)?;
        }
        let m = file.symlink_metadata().context(FILES_CHANGED)?;
        ensure!(
            m.is_file() && trusted(&m) && m.mode() & 0o777 == 0o444 && m.len() <= 1024,
            FILES_CHANGED
        );
        String::from_utf8(read_file(&file, 1024)?).map_err(|_| anyhow!(FILES_CHANGED))
    };
    let body = read("access")?;
    let key = body.trim().trim_start_matches("requirepass ");
    ensure!(
        re!("^[0-9a-f]{48}$").is_match(key) && body == access(engine, key),
        FILES_CHANGED
    );
    let conf = read("server.conf")?;
    let editable = conf.strip_prefix(prefix).context(FILES_CHANGED)?;
    ensure!(valid_config(engine, editable), FILES_CHANGED);
    Ok((key.into(), editable.into()))
}
pub(super) fn valid_name(name: &str) -> bool {
    !matches!(
        name,
        "mysql"
            | "performance_schema"
            | "information_schema"
            | "sys"
            | "postgres"
            | "template0"
            | "template1"
    ) && !name.starts_with("pg_")
        && re!("^[a-z][a-z0-9_]{0,21}$").is_match(name)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Operation {
    pub kind: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    file: String,
    hour: Option<i32>,
    keep: Option<i32>,
    #[serde(default)]
    text: String,
    #[serde(default)]
    expected: String,
}
impl Operation {
    pub fn valid(&self, engine: &str) -> bool {
        let sql = matches!(engine, "mysql" | "postgres");
        let n = self.name.is_empty();
        let named = valid_name(&self.name);
        let kind = self.kind.as_str();
        if !sql && engine != "redis"
            || kind != "configure" && (!self.text.is_empty() || !self.expected.is_empty())
            || kind != "schedule" && (self.hour.is_some() || self.keep.is_some())
            || !matches!(kind, "restore" | "removeBackup") && !self.file.is_empty()
        {
            return false;
        }
        match kind {
            "overview" | "password" | "scheduled" => n,
            "rotate" => !sql && n,
            "create" | "drop" | "grant" | "revoke" => sql && named,
            "backup" => {
                if sql {
                    named
                } else {
                    n
                }
            }
            "restore" => backup::valid_file(engine, &self.file) && if sql { named } else { n },
            "removeBackup" => n && backup::valid_file(engine, &self.file),
            "schedule" => {
                n && matches!(
                    (self.hour, self.keep),
                    (Some(-1), Some(0)) | (Some(0..=23), Some(1..=90))
                )
            }
            "configure" => {
                n && valid_config(engine, &self.text) && valid_config(engine, &self.expected)
            }
            _ => false,
        }
    }
}
#[derive(Serialize)]
pub(super) struct Row {
    pub name: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    login: String,
    enabled: bool,
}
#[derive(Clone, Copy)]
pub(super) struct Db<'a> {
    pub d: &'a Deployment,
    pub c: &'a Container,
    pub ctx: Driver<'a>,
}
impl Db<'_> {
    pub fn engine(&self) -> &str {
        &self.d.template.database
    }
    // Use only the inspected container ID, with SQL, secrets and dumps sent
    // on stdin. Never propagate diagnostic output from the database CLI.
    pub fn exec(&self, args: &[&str], input: Option<File>, output: Option<File>) -> Result<String> {
        let mut cmd = subprocess::docker(Some(self.ctx.dir), &["exec", "-i", &self.c.id]);
        cmd.args(args);
        if let Some(f) = input {
            cmd.stdin(f);
        }
        let result = subprocess::capture(&mut cmd, self.ctx.deadline, 8 << 20, output);
        if Instant::now() >= self.ctx.deadline {
            bail!("数据库操作超时，请刷新并核对数据")
        }
        match result {
            Ok(out) if out.status.success() && !out.truncated => Ok(out.out),
            _ => bail!("数据库命令执行失败，请检查服务状态、授权和可用空间"),
        }
    }
    pub fn sql(&self, name: &str, query: &str) -> Result<String> {
        let mut input = tempfile::tempfile_in(self.ctx.dir)?;
        writeln!(input, "{query}")?;
        input.rewind()?;
        let name = if name.is_empty() { self.engine() } else { name };
        match self.engine() {
            "mysql" => self.exec(
                &[
                    "sh",
                    "-ec",
                    &format!(
                        r#"{MYSQL}exec mysql -uroot --batch --skip-column-names --binary-mode "$1""#
                    ),
                    "db",
                    name,
                ],
                Some(input),
                None,
            ),
            "postgres" => self.exec(
                &[
                    "psql",
                    "-XqAt",
                    "-v",
                    "ON_ERROR_STOP=1",
                    "-U",
                    "postgres",
                    "-d",
                    name,
                ],
                Some(input),
                None,
            ),
            _ => bail!(INVALID),
        }
    }
    fn count(&self) -> Option<u64> {
        let value=match self.engine(){
      "redis"=>self.exec(&["sh","-ec",&format!("{REDIS}redis-cli --raw info clients")],None,None).ok()?.lines().find_map(|s|s.strip_prefix("connected_clients:"))?.trim().to_string(),
      "mysql"=>self.sql("","SELECT VARIABLE_VALUE FROM performance_schema.global_status WHERE VARIABLE_NAME='Threads_connected';").ok()?,
      _=>self.sql("","SELECT count(*) FROM pg_stat_activity WHERE backend_type='client backend';").ok()?
    };
        Some(value.parse::<u64>().ok()?.saturating_sub(1))
    }
    fn login(&self, name: &str) -> String {
        format!("ss_{name}_{}", &self.d.volume_owner[..6])
    }
    pub fn rows(&self) -> Result<Vec<Row>> {
        let suffix = &self.d.volume_owner[..6];
        let query = match self.engine() {
            "redis" => return Ok(vec![]),
            "mysql" => format!(
                "SELECT CONCAT(HEX(SCHEMA_NAME),':',IF(account_locked IS NULL,'',IF(account_locked='N','true','false'))) FROM information_schema.schemata LEFT JOIN mysql.user ON User=CONCAT('ss_',SCHEMA_NAME,'_{suffix}') AND Host='%' ORDER BY SCHEMA_NAME;"
            ),
            _ => format!(
                "SELECT concat(encode(convert_to(datname,'UTF8'),'hex'),':',coalesce(rolcanlogin::text,'')) FROM pg_database LEFT JOIN pg_roles ON rolname='ss_'||datname||'_{suffix}' WHERE NOT datistemplate ORDER BY datname;"
            ),
        };
        let raw = self.sql("", &query)?;
        // Names are hex so an embedded newline cannot create an apparent row.
        Ok(raw
            .lines()
            .filter_map(|s| {
                let (hex, active) = s.split_once(':')?;
                if !hex.is_ascii() || hex.len() > 44 || hex.len() % 2 != 0 {
                    return None;
                }
                let bytes = (0..hex.len())
                    .step_by(2)
                    .map(|i| u8::from_str_radix(&hex[i..i + 2], 16))
                    .collect::<std::result::Result<Vec<_>, _>>()
                    .ok()?;
                let name = String::from_utf8(bytes).ok()?;
                valid_name(&name).then(|| Row {
                    login: if active.is_empty() {
                        String::new()
                    } else {
                        self.login(&name)
                    },
                    name,
                    enabled: active == "true",
                })
            })
            .collect())
    }
    pub fn create(&self, name: &str) -> Result<()> {
        ensure!(valid_name(name), INVALID);
        if self.engine() == "mysql" {
            self.sql(
                "",
                &format!("CREATE DATABASE \x60{name}\x60 CHARACTER SET utf8mb4;"),
            )?;
        } else {
            self.sql("", &format!(r#"CREATE DATABASE "{name}";"#))?;
            self.sql(
                "",
                &format!(r#"REVOKE CONNECT ON DATABASE "{name}" FROM PUBLIC;"#),
            )?;
        }
        Ok(())
    }
    fn manage(&self, op: &Operation) -> Result<Value> {
        let name = &op.name;
        let row = self
            .rows()?
            .into_iter()
            .find(|r| &r.name == name)
            .context("数据库不存在，请刷新列表")?;
        let mysql = self.engine() == "mysql";
        let user = self.login(name);
        if op.kind == "drop" {
            ensure!(!row.enabled, "请先停用该库的应用账号");
            let mut query = if mysql {
                format!("DROP DATABASE \x60{name}\x60;")
            } else {
                format!("DROP DATABASE \"{name}\";")
            };
            if !row.login.is_empty() {
                query.push_str(&if mysql {
                    format!("\nDROP USER '{user}'@'%';")
                } else {
                    format!("\nDROP ROLE {user};")
                });
            }
            self.sql("", &query)?;
            return Ok(json!({}));
        }
        let grant = op.kind == "grant";
        ensure!(grant != row.enabled, "账号状态已变化，请刷新后重试");
        if !grant {
            self.sql(
                "",
                &if mysql {
                    format!("ALTER USER '{user}'@'%' ACCOUNT LOCK;")
                } else {
                    format!("ALTER ROLE {user} NOLOGIN;")
                },
            )?;
            return Ok(json!({}));
        }
        let password = secret(24)?;
        let action = if row.login.is_empty() {
            "CREATE"
        } else {
            "ALTER"
        };
        if mysql {
            let escaped = match self.sql("", "SELECT @@global.partial_revokes;")?.as_str() {
                "0" => name.replace('_', "\\_"),
                "1" => name.clone(),
                _ => bail!(INVALID),
            };
            let account = format!("'{user}'@'%'");
            self.sql("",&format!("{action} USER {account} IDENTIFIED BY '{password}' ACCOUNT LOCK;\nGRANT ALL PRIVILEGES ON \x60{escaped}\x60.* TO {account};\nALTER USER {account} ACCOUNT UNLOCK;"))?;
        } else {
            self.sql(
                name,
                &format!(
                    r#"BEGIN;
{action} ROLE {user} LOGIN PASSWORD '{password}';
GRANT CONNECT ON DATABASE "{name}" TO {user};
GRANT USAGE, CREATE ON SCHEMA public TO {user};
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO {user};
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO {user};
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO {user};
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO {user};
COMMIT;"#
                ),
            )?;
        }
        Ok(json!({"username":user,"password":password}))
    }
    fn update(&self, file: &str, prev: &str, next: &str) -> Result<()> {
        let path = self.ctx.dir.join("runtime").join(file);
        let restart = |ctx| -> Result<()> {
            self.d.compose(ctx, &["restart", "app"])?;
            self.d.ready(ctx)
        };
        ensure!(read_file(&path, 1024)? == prev.as_bytes(), FILES_CHANGED);
        atomic_write(&path, next.as_bytes(), 0o444)?;
        if restart(self.ctx).is_err() {
            ensure!(
                atomic_write(&path, prev.as_bytes(), 0o444).is_ok()
                    && restart(Driver::new(self.ctx.dir, 240)).is_ok(),
                "应用失败，恢复原设置时发生错误，请检查容器和配置文件"
            );
            bail!("服务未通过健康检查，已恢复原设置")
        }
        Ok(())
    }
    pub fn action(&self, op: &Operation) -> Result<Value> {
        let engine = self.engine();
        ensure!(op.valid(engine), INVALID);
        let (password, config) = files(self.ctx.dir, engine, false)?;
        let running = self.c.running && self.c.health == "healthy";
        let mut result = json!({});
        match op.kind.as_str() {
            "password" => result["password"] = json!(password),
            "overview" => {
                result["config"] = json!(config);
                if let Some((hour, keep)) = self.d.schedule()? {
                    result["schedule"] = json!({"hour":hour,"keep":keep});
                }
                result["backups"] = json!(self.backups()?);
                if running {
                    if let Ok(text) = self.ctx.docker(&[
                        "stats",
                        "--no-stream",
                        "--format",
                        "{{.CPUPerc}} · {{.MemUsage}}",
                        &self.c.id,
                    ]) {
                        result["resources"] = json!(text)
                    }
                    if let Some(n) = self.count() {
                        result["connections"] = json!(n.to_string())
                    }
                    match self.rows() {
                        Ok(rows) => result["databases"] = json!(rows),
                        Err(e) => result["warning"] = json!(e.to_string()),
                    }
                }
            }
            "schedule" => self
                .d
                .set_schedule(op.hour.context(INVALID)?, op.keep.context(INVALID)?)?,
            "removeBackup" => self.delete(&op.file)?,
            _ if !running => bail!("数据库尚未就绪，请启动后刷新"),
            "configure" => {
                ensure!(op.expected == config, "配置已变化，请刷新后再修改");
                let p = spec(engine).0;
                self.update(
                    "server.conf",
                    &format!("{p}{config}"),
                    &format!("{p}{}", op.text),
                )?
            }
            "rotate" => self.update(
                "access",
                &access(engine, &password),
                &access(engine, &secret(24)?),
            )?,
            "backup" => self.backup(&op.name, false)?,
            "scheduled" => self.scheduled()?,
            "restore" => self.restore(&op.file, &op.name)?,
            "create" => self.create(&op.name)?,
            _ => return self.manage(op),
        }
        Ok(result)
    }
}
