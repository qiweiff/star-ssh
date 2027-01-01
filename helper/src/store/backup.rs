use super::*;
use compose::Driver;
use database::{Db, MYSQL, REDIS, valid_name};
use recipe::{CHANGED, Deployment, INVALID, Request, instance};
use std::io::{BufReader, Seek};

#[derive(Serialize)]
pub(super) struct Backup {
    pub file: String,
    size: u64,
    modified: i64,
    automatic: bool,
    name: String,
}
fn extension(engine: &str) -> &'static str {
    match engine {
        "redis" => "rdb",
        "mysql" => "sql",
        "postgres" => "dump",
        _ => "",
    }
}
fn parse(engine: &str, file: &str) -> Option<(bool, String)> {
    let m = re!(
        r"^[0-9]{8}-[0-9]{6}-[0-9a-f]{8}-(manual|auto)-([a-z][a-z0-9_]{0,21})\.(sql|dump|rdb)$"
    )
    .captures(file)?;
    if &m[3] != extension(engine)
        || !(if engine == "redis" {
            &m[2] == "redis"
        } else {
            valid_name(&m[2])
        })
    {
        return None;
    }
    Some((&m[1] == "auto", m[2].to_string()))
}
pub(super) fn valid_file(engine: &str, file: &str) -> bool {
    parse(engine, file).is_some()
}
impl Db<'_> {
    fn backup_path(&self, file: &str) -> Result<PathBuf> {
        ensure!(valid_file(self.engine(), file), INVALID);
        let dir = self.ctx.dir.join("backups");
        private_program_directory(&dir, false)?;
        let path = dir.join(file);
        let m = path.symlink_metadata()?;
        ensure!(
            m.is_file() && trusted(&m) && m.mode() & 0o777 == 0o600 && m.len() > 0,
            "备份不属于当前应用或文件已变化"
        );
        Ok(path)
    }
    pub fn backups(&self) -> Result<Vec<Backup>> {
        let dir = self.ctx.dir.join("backups");
        if !exists(&dir)? {
            return Ok(vec![]);
        }
        private_program_directory(&dir, false)?;
        let mut files = Vec::new();
        for item in fs::read_dir(&dir)? {
            let item = item?;
            let Ok(file) = item.file_name().into_string() else {
                continue;
            };
            let Some((automatic, name)) = parse(self.engine(), &file) else {
                continue;
            };
            if self.backup_path(&file).is_err() {
                continue;
            }
            let m = item.metadata()?;
            files.push(Backup {
                file,
                size: m.len(),
                modified: m.mtime(),
                automatic,
                name,
            });
        }
        files.sort_by(|a, b| {
            b.modified
                .cmp(&a.modified)
                .then_with(|| a.file.cmp(&b.file))
        });
        Ok(files)
    }
    pub fn delete(&self, file: &str) -> Result<()> {
        fs::remove_file(self.backup_path(file)?)?;
        Ok(())
    }
    fn events(&self, name: &str, f: &mut File) -> Result<()> {
        if self.sql(
            "",
            &format!("SELECT COUNT(*) FROM information_schema.events WHERE event_schema='{name}';"),
        )? == "0"
        {
            return Ok(());
        }
        let mut events = tempfile::tempfile_in(self.ctx.dir)?;
        self.exec(&["sh","-ec",&format!(r#"{MYSQL}exec mysqldump -uroot --events --no-data --no-create-info --skip-triggers --no-tablespaces --set-gtid-purged=OFF "$1""#),"db",name],None,Some(events.try_clone()?))?;
        events.rewind()?;
        // Preserve event definitions for inspection but never run a second copy
        // when importing the database into another schema.
        f.write_all(b"\n-- StarSSH: review scheduled events and recreate manually.\n-- ")?;
        let mut input = BufReader::new(events);
        let mut buf = [0; 8192];
        loop {
            let n = input.read(&mut buf)?;
            if n == 0 {
                break;
            }
            for chunk in buf[..n].split_inclusive(|c| *c == b'\n') {
                f.write_all(chunk)?;
                if chunk.ends_with(b"\n") {
                    f.write_all(b"-- ")?
                }
            }
        }
        f.write_all(b"\n")?;
        Ok(())
    }
    pub fn backup(&self, name: &str, auto: bool) -> Result<()> {
        let engine = self.engine();
        let name = if engine == "redis" { "redis" } else { name };
        ensure!(valid_name(name), INVALID);
        let dir = self.ctx.dir.join("backups");
        private_program_directory(&dir, true)?;
        let kind = if auto { "auto" } else { "manual" };
        let filename = format!(
            "{}-{}-{kind}-{name}.{}",
            chrono::Local::now().format("%Y%m%d-%H%M%S"),
            secret(4)?,
            extension(engine)
        );
        let mut tmp = NamedTempFile::new_in(&dir)?;
        let file = Some(tmp.as_file().try_clone()?);
        match engine {
            "redis" => {
                self.exec(
                    &["sh", "-ec", &format!("{REDIS}exec redis-cli --rdb -")],
                    None,
                    file,
                )?;
            }
            "mysql" => {
                self.exec(&["sh","-ec",&format!(r#"{MYSQL}exec mysqldump -uroot --single-transaction --quick --routines --triggers --skip-events --hex-blob --no-tablespaces --set-gtid-purged=OFF "$1""#),"db",name],None,file)?;
                self.events(name, tmp.as_file_mut())?;
            }
            _ => {
                self.exec(
                    &[
                        "pg_dump",
                        "-U",
                        "postgres",
                        "-Fc",
                        "--no-owner",
                        "--no-privileges",
                        "-d",
                        name,
                    ],
                    None,
                    file,
                )?;
            }
        }
        tmp.as_file().sync_all()?;
        ensure!(tmp.as_file().metadata()?.len() != 0, "未生成有效备份");
        tmp.persist_noclobber(dir.join(filename))
            .map_err(|e| e.error)?;
        Ok(())
    }
    pub fn restore(&self, file: &str, name: &str) -> Result<()> {
        let f = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(self.backup_path(file)?)?;
        if self.engine() == "redis" {
            return self.restore_redis(f);
        }
        self.create(name)
            .map_err(|_| anyhow!("新库创建失败，请使用未占用的数据库名称"))?;
        let result = if self.engine() == "mysql" {
            self.exec(
                &[
                    "sh",
                    "-ec",
                    &format!(r#"{MYSQL}exec mysql --binary-mode -uroot "$1""#),
                    "db",
                    name,
                ],
                Some(f),
                None,
            )
        } else {
            self.exec(
                &[
                    "pg_restore",
                    "--exit-on-error",
                    "--single-transaction",
                    "--no-owner",
                    "--no-privileges",
                    "-U",
                    "postgres",
                    "-d",
                    name,
                ],
                Some(f),
                None,
            )
        };
        ensure!(
            result.is_ok(),
            "导入失败，已保留新建的数据库供检查，请勿将其当作完整恢复"
        );
        Ok(())
    }
    fn restore_redis(&self, f: File) -> Result<()> {
        self.backup("", false).context("恢复前备份失败")?;
        self.exec(
            &[
                "sh",
                "-ec",
                r#"umask 077
cd /data
rm -f .starssh-incoming
cat >.starssh-incoming
redis-check-rdb .starssh-incoming
chown redis:redis .starssh-incoming"#,
            ],
            Some(f),
            None,
        )
        .context("RDB 快照预检失败，未停止 Redis")?;
        let before = format!(".starssh-before-{}", secret(8)?);
        let swap = |ctx: Driver, script: &str| -> Result<()> {
            self.d.require_volume(ctx)?;
            let c = self.d.inspect(ctx, false)?;
            ensure!(!c.running && c.id == self.c.id, CHANGED);
            ctx.docker(&[
                "run",
                "--pull=never",
                "--rm",
                "--network",
                "none",
                "--mount",
                &format!("type=volume,source={},target=/data", self.d.volume()),
                "--entrypoint",
                "sh",
                &self.d.template.reference(),
                "-ec",
                script,
            ])?;
            Ok(())
        };
        let start = |ctx| -> Result<()> {
            self.d.compose(ctx, &["start", "app"])?;
            self.d.ready(ctx)
        };
        let recover = || Driver::new(self.ctx.dir, 180);
        if let Err(e) = self.d.compose(self.ctx, &["stop", "app"]) {
            start(recover()).context("停止失败，无法确认原数据已重新启动")?;
            return Err(e);
        }
        let replace = format!(
            "cd /data; test -s dump.rdb; ln dump.rdb {before}; mv -f .starssh-incoming dump.rdb"
        );
        if swap(self.ctx, &replace).is_err() || start(self.ctx).is_err() {
            // A timeout may have followed a successful swap. Only roll back the
            // hard link created by this invocation, never another interrupted one.
            let ctx = recover();
            let undo = format!(
                "cd /data; if test -f {before}; then if test {before} -ef dump.rdb; then rm {before}; else mv -f {before} dump.rdb; fi; fi; rm -f .starssh-incoming"
            );
            ensure!(
                self.d.compose(ctx, &["stop", "app"]).is_ok()
                    && swap(ctx, &undo).is_ok()
                    && start(ctx).is_ok(),
                "Redis 恢复失败，自动回退未完成，请检查服务及恢复前备份"
            );
            bail!("Redis 恢复失败，已回退到原数据")
        }
        self.exec(&["rm", "-f", &format!("/data/{before}")], None, None)?;
        Ok(())
    }
    pub fn scheduled(&self) -> Result<()> {
        let (_, keep) = self.d.schedule()?.context(CHANGED)?;
        let names = if self.engine() == "redis" {
            vec!["redis".to_owned()]
        } else {
            self.rows()?.into_iter().map(|r| r.name).collect()
        };
        let mut errors = Vec::new();
        let mut succeeded = HashSet::new();
        for name in names {
            let mut db = *self;
            db.ctx.deadline = db
                .ctx
                .deadline
                .min(Instant::now() + Duration::from_secs(540));
            match db.backup(&name, true) {
                Ok(()) => {
                    succeeded.insert(name);
                }
                Err(e) => errors.push(format!("{name}: {e}")),
            }
        }
        let mut counts = BTreeMap::<String, i32>::new();
        for file in self.backups()? {
            if file.automatic && succeeded.contains(&file.name) {
                let count = counts.entry(file.name).or_default();
                *count += 1;
                if *count > keep
                    && let Err(e) = self.delete(&file.file)
                {
                    errors.push(e.to_string())
                }
            }
        }
        ensure!(errors.is_empty(), "{}", errors.join("\n"));
        Ok(())
    }
}
impl Deployment {
    fn cron(&self) -> PathBuf {
        Path::new("/etc/cron.d").join(self.project())
    }
    pub fn cron_body(&self, hour: i32, keep: i32) -> String {
        format!(
            "# StarSSH backups: keep {keep}\nPATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\n0 {hour} * * * root {} app-store backup {} {}\n",
            crate::HELPER_PATH,
            self.id,
            self.instance
        )
    }
    pub fn parse_schedule(&self, s: &str) -> Result<(i32, i32)> {
        let mut lines = s.lines();
        let keep = lines
            .next()
            .and_then(|l| l.strip_prefix("# StarSSH backups: keep "))
            .and_then(|v| v.parse().ok())
            .context(CHANGED)?;
        let hour = lines
            .nth(1)
            .and_then(|l| l.split(' ').nth(1))
            .and_then(|v| v.parse().ok())
            .context(CHANGED)?;
        ensure!(
            (1..=90).contains(&keep) && (0..=23).contains(&hour) && s == self.cron_body(hour, keep),
            "同名定时任务已变化，请检查 /etc/cron.d"
        );
        Ok((hour, keep))
    }
    pub fn schedule(&self) -> Result<Option<(i32, i32)>> {
        let path = self.cron();
        if !exists(&path)? {
            return Ok(None);
        }
        let m = path.symlink_metadata()?;
        ensure!(
            m.is_file() && trusted(&m) && m.mode() & 0o022 == 0 && m.len() <= 1024,
            CHANGED
        );
        let body = String::from_utf8(read_file(&path, 1024)?)?;
        Ok(Some(self.parse_schedule(&body)?))
    }
    pub fn set_schedule(&self, hour: i32, keep: i32) -> Result<()> {
        let old = self.schedule()?;
        if hour < 0 {
            if old.is_some() {
                fs::remove_file(self.cron())?
            }
            return Ok(());
        }
        ensure!(
            installed("cron") || installed("crond"),
            "未检测到 Cron，请先安装并启动支持 /etc/cron.d 的 Cron 服务"
        );
        atomic_write(self.cron(), self.cron_body(hour, keep).as_bytes(), 0o644)
    }
}
pub(super) fn scheduled(id: &str, token: &str) -> Result<()> {
    ensure!(
        uid() == 0
            && instance(token)
            && serde_json::from_str::<Value>(include_str!("../../store-databases.json"))?
                .get(id)
                .is_some(),
        INVALID
    );
    let dir = app_dir(id, false)?;
    let (d, retained) = Deployment::read(&dir, id)?.context(CHANGED)?;
    ensure!(
        !retained && d.instance == token && d.schedule()?.is_some(),
        CHANGED
    );
    let request = json!({"id":id,"template":d.template,"request":{"type":"database","instance":token,"operation":{"kind":"scheduled"}}});
    compose::run(Request::parse(&serde_json::to_vec(&request)?)?)?;
    Ok(())
}
