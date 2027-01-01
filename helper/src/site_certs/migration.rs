//! Rebase a copied data directory. Only edit the destination, while the
//! desktop still has the original tree available for rollback.
use super::*;

const ENTRIES: [&str; 4] = ["nginx", "websites", "certs", "acme"];

struct Copy<'a> {
    old: &'a Path,
    new: &'a Path,
}

impl Copy<'_> {
    fn validate(&self) -> Result<()> {
        for path in [self.old, self.new] {
            let raw = path.to_str().context("invalid data directory")?;
            ensure!(
                path.is_absolute()
                    && !raw.contains(['$', '*', '?', '[', ']', '\\', '"'])
                    && !raw.contains(char::is_control)
                    && !raw.split('/').any(|part| matches!(part, "." | "..")),
                "不能安全迁移数据目录 {}",
                path.display()
            );
        }
        ensure!(
            !self.old.starts_with(self.new) && !self.new.starts_with(self.old),
            "新旧数据目录不能相同或相互嵌套"
        );
        for p in self.new.ancestors().collect::<Vec<_>>().into_iter().rev() {
            let m = p.symlink_metadata()?;
            ensure!(
                m.is_dir()
                    && crate::trusted(&m)
                    && (m.mode() & 0o022 == 0 || m.mode() & 0o1000 != 0),
                "目标路径不安全或含符号链接 {}",
                p.display()
            );
        }
        Ok(())
    }

    // A recorded data directory can have unrelated siblings. The desktop
    // copies managed entries only, so never do a prefix replacement on text.
    fn moved(&self, raw: &str) -> Result<Option<PathBuf>> {
        let Ok(relative) = Path::new(raw).strip_prefix(self.old) else {
            return Ok(None);
        };
        if !ENTRIES.iter().any(|k| relative.starts_with(layout(k))) {
            return Ok(None);
        }
        ensure!(
            !raw.split('/').any(|part| part == "..") && !raw.contains('$'),
            "无法确认路径归属 {raw}"
        );
        let mut p = self.new.join(relative);
        if raw.ends_with('/') {
            p.push("");
        }
        Ok(Some(p))
    }

    fn rebase(&self, value: &mut Value) -> Result<()> {
        if let Some(raw) = value.as_str()
            && let Some(path) = self.moved(raw)?
        {
            *value = json!(path);
        }
        Ok(())
    }

    fn references_old(&self, text: &str) -> bool {
        if !text.contains(self.old.to_str().unwrap()) {
            return false;
        }
        ENTRIES.iter().any(|k| {
            let prefix = self.old.join(layout(k));
            text.match_indices(prefix.to_str().unwrap())
                .any(|(i, matched)| {
                    text[i + matched.len()..]
                        .chars()
                        .next()
                        .is_none_or(|c| c == '/' || c.is_whitespace() || matches!(c, '"' | '\''))
                })
        })
    }

    fn config(&self, source: &str) -> Result<String> {
        let mut out = source.to_owned();
        for (name, arg, range) in nginx::directives(source).into_iter().rev() {
            if matches!(
                name.as_str(),
                "include"
                    | "alias"
                    | "root"
                    | "ssl_certificate"
                    | "ssl_certificate_key"
                    | "ssl_client_certificate"
                    | "ssl_trusted_certificate"
                    | "proxy_ssl_certificate"
                    | "proxy_ssl_certificate_key"
                    | "proxy_ssl_trusted_certificate"
            ) && let Some(path) = self.moved(&arg)?
            {
                out.replace_range(range, &nginx::quote(path.to_str().context("invalid path")?));
            }
        }
        // Don't guess at paths embedded in expressions, custom headers, etc.
        ensure!(
            !nginx::tokens(&out).any(|t| self.references_old(t.as_str())),
            "自定义 Nginx 指令含无法自动迁移的旧路径"
        );
        Ok(out)
    }

    fn certificate(&self, path: &Path, record: &mut Value) -> Result<()> {
        let dir = path.parent().context("invalid certificate path")?;
        let name = dir
            .file_name()
            .and_then(|s| s.to_str())
            .context("invalid certificate name")?;
        check_name(name)?;
        cert::parse_record(name, record.clone())?;
        for (field, file) in [
            ("certDir", ""),
            ("certPath", "server.crt"),
            ("keyPath", "server.key"),
            ("caCertPath", "ca.crt"),
        ] {
            if s(record, field).is_empty() {
                continue;
            }
            if record["certType"] == "external" {
                ensure!(
                    self.moved(s(record, field))?.is_none(),
                    "外部证书 {name} 位于待迁移的受管目录，请先移出"
                );
            } else {
                self.rebase(&mut record[field])?;
                ensure!(
                    Path::new(s(record, field)) == dir.join(file),
                    "证书 {name} 的 {field} 与受管目录不符"
                );
            }
        }
        if let Some(settings) = record.get_mut("settings") {
            ensure!(
                !self.references_old(s(settings, "script")),
                "证书 {name} 的部署脚本引用了旧路径，请先修改脚本"
            );
            if let Some(dirs) = settings
                .get_mut("directories")
                .and_then(Value::as_array_mut)
            {
                for p in dirs {
                    self.rebase(p)?;
                }
            }
        }
        Ok(())
    }

    fn apply(
        &self,
        test: impl FnOnce(&Path) -> Result<Vec<u8>>,
        refresh: impl FnOnce(&Path) -> Result<()>,
    ) -> Result<Value> {
        self.validate()?;
        let nginx = self.new.join(layout("nginx"));
        let conf = nginx.join("conf");
        let websites = self.new.join(layout("websites"));
        let certs = self.new.join(layout("certs"));
        let mut configs = vec![];
        let mut records = vec![];
        // cp -a preserves links. Inspect each ancestor before descending or
        // invoking nginx -t, including the copied executable and log files.
        for key in ENTRIES {
            let root = self.new.join(layout(key));
            match root.symlink_metadata() {
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e.into()),
                Ok(_) => crate::private_program_directory(&root, false)?,
            }
            let mut dirs = vec![root];
            while let Some(dir) = dirs.pop() {
                for p in files(&dir)? {
                    let meta = p.symlink_metadata()?;
                    ensure!(
                        meta.is_file() || meta.is_dir(),
                        "无法安全迁移符号链接或特殊文件 {}",
                        p.display()
                    );
                    if meta.is_dir() {
                        dirs.push(p);
                    } else if p.starts_with(&conf)
                        && matches!(p.extension().and_then(|e| e.to_str()), Some("conf" | "inc"))
                    {
                        configs.push(p);
                    } else if (dir == websites && p.extension().is_some_and(|e| e == "json"))
                        || (dir.parent() == Some(&certs) && p.ends_with("record.json"))
                    {
                        records.push(p);
                    }
                }
            }
        }
        let bin = nginx.join("sbin/nginx");
        let installed = bin.try_exists()? || !configs.is_empty();
        if installed {
            crate::private_program_directory(nginx.join("sbin"), false)?;
            let m = bin.symlink_metadata()?;
            ensure!(
                m.is_file()
                    && crate::trusted(&m)
                    && m.mode() & 0o022 == 0
                    && conf.join("nginx.conf").is_file(),
                "Nginx 配置或程序不完整，请先修复"
            );
        }
        transaction(|t| {
            let mut hashes = BTreeMap::new();
            for p in configs {
                let old = text(&p)?;
                let new = self
                    .config(&old)
                    .with_context(|| format!("迁移 {} 失败", p.display()))?;
                if new != old {
                    t.change(
                        &p,
                        Some(new.as_bytes()),
                        p.symlink_metadata()?.mode() & 0o777,
                    )?;
                    hashes.insert(p, (sha(&old), sha(&new)));
                }
            }
            for p in records {
                let original = read_json(&p)?;
                let mut v = original.clone();
                if p.starts_with(&certs) {
                    self.certificate(&p, &mut v)?;
                } else {
                    website::validate(&v)?;
                    let name = s(&v, "name");
                    ensure!(p == websites.join(format!("{name}.json")), "网站名称不符");
                    let config = conf.join("conf.d").join(format!("{name}.conf"));
                    if let Some((before, after)) = hashes.get(&config)
                        && s(&v, "configHash") == before
                    {
                        v["configHash"] = json!(after);
                    }
                    v["configPath"] = json!(config);
                    for field in ["certDir", "certPath", "keyPath", "staticRoot"] {
                        if let Some(value) = v.get_mut(field) {
                            self.rebase(value)?;
                        }
                    }
                }
                if v != original {
                    t.put(p, serde_json::to_vec_pretty(&v)?)?;
                }
            }
            if installed {
                // -T validates just like -t and includes custom snippets even
                // outside the data tree. Never edit or log those snippets.
                let effective = String::from_utf8(test(&nginx)?)?;
                ensure!(
                    !nginx::tokens(&effective).any(|t| self.references_old(t.as_str())),
                    "Nginx 引用的其他配置仍使用旧路径，请先修改"
                );
                // Last fallible operation. If the manager rejects the change
                // the old unit is restored before our file rollback runs.
                refresh(&nginx)?;
            }
            Ok(
                json!({"ok":true, "updated":t.previous.len(), "migratedFrom":self.old, "migratedTo":self.new}),
            )
        })
    }
}

fn verify_target(expected: &Path, actual: &Path) -> Result<()> {
    ensure!(
        actual.as_os_str() == expected.as_os_str(),
        "远端数据目录与迁移目标不符"
    );
    Ok(())
}

pub(super) fn rewrite(f: Flags) -> Result<Value> {
    let previous = f.req("--previous-root")?;
    let expected = Path::new(f.req("--expected-root")?);
    let target = remote_data_dir();
    verify_target(expected, &target)?;
    let copy = Copy {
        old: Path::new(previous),
        new: &target,
    };
    copy.validate()?;
    let _cert = lock_certificate_files()?;
    let _nginx = nginx_lock()?;
    verify_target(expected, &remote_data_dir())?;
    copy.apply(
        |base| {
            verify_target(expected, &remote_data_dir())?;
            nginx::invoke_in(
                base,
                &base.join("sbin/nginx"),
                &base.join("conf/nginx.conf"),
                &["-T"],
            )
        },
        |base| {
            verify_target(expected, &remote_data_dir())?;
            nginx::service_at(base)
                .refresh_pid_if_installed(&copy.old.join(layout("nginx")).join("run/nginx.pid"))
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rebase_only_managed_paths_and_rollback_invalid_nginx() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let new = tmp.path().join("new data");
        let copy = Copy {
            old: Path::new("/old"),
            new: &new,
        };
        let conf = new.join("nginx/conf");
        let site = conf.join("conf.d/demo.conf");
        mkdir(site.parent().unwrap())?;
        mkdir(new.join("nginx/sbin"))?;
        atomic_write(new.join("nginx/sbin/nginx"), b"", 0o700)?;
        fs::write(conf.join("nginx.conf"), "include conf.d/*.conf;")?;
        let snippet = conf.join("acme-challenge.inc");
        fs::write(
            &snippet,
            "alias /old/acme/http-01/.well-known/acme-challenge/;",
        )?;
        let original = "# keep /old/certs/demo\ninclude '/old/nginx/conf/acme-challenge.inc';\nssl_certificate /old/certs/demo/server.crt;\nssl_certificate_key \"/old/certs/demo/server.key\";\nroot /old/certs-backup;\nadd_header Custom 'keep';";
        fs::write(&site, original)?;
        let metadata = new.join("websites/demo.json");
        let mut web = json!({"name":"demo","type":"static","domains":["demo.test"],"staticRoot":"/srv/www",
            "httpsEnabled":true,"httpsPort":443,"configPath":"/old/nginx/conf/conf.d/demo.conf",
            "certDir":"/old/certs/demo","certPath":"/old/certs/demo/server.crt","keyPath":"/old/certs/demo/server.key",
            "configHash":sha(original),"unknown":"preserved"});
        write_json(&metadata, &web)?;
        let record = new.join("certs/demo/record.json");
        let cert = json!({"name":"demo","certType":"public","certDir":"/old/certs/demo",
            "keyPath":"/old/certs/demo/server.key","certPath":"/old/certs/demo/server.crt",
            "caCertPath":"/old/certs/demo/ca.crt","settings":{"directories":["/srv/shared"]}});
        write_json(&record, &cert)?;
        let external = new.join("certs/ext/record.json");
        let ext = json!({"name":"ext","certType":"external","certDir":"/old/shared","certPath":"/old/shared/ext.crt","keyPath":"/old/shared/ext.key"});
        write_json(&external, &ext)?;
        let result = copy.apply(|_| bail!("validation failed"), |_| panic!("too early"));
        assert_eq!(result.unwrap_err().to_string(), "validation failed");
        assert!(
            copy.apply(
                |_| Ok(b"ssl_certificate /old/certs/demo/server.crt;".to_vec()),
                |_| panic!("too early")
            )
            .is_err()
        );
        let refresh = copy.apply(|_| read(&site), |_| bail!("service failed"));
        assert_eq!(refresh.unwrap_err().to_string(), "service failed");
        assert_eq!(text(&site)?, original);
        assert_eq!(read_json(&record)?, cert);
        assert_eq!(read_json(&metadata)?, web);

        let result = copy.apply(|_| read(&site), |_| Ok(()))?;
        assert_eq!(result["migratedFrom"], "/old");
        assert_eq!(result["migratedTo"], json!(new));
        assert_eq!(result["updated"], 4);
        let body = text(&site)?;
        assert!(body.starts_with("# keep /old/certs/demo\n"));
        assert!(body.ends_with("root /old/certs-backup;\nadd_header Custom 'keep';"));
        assert!(body.contains(&format!("include \"{}\";", snippet.display())));
        assert!(body.contains(&format!(
            "ssl_certificate_key \"{}/certs/demo/server.key\";",
            new.display()
        )));
        assert!(text(&snippet)?.ends_with("acme-challenge/\";"));
        let cert = read_json(&record)?;
        assert_eq!(cert["caCertPath"], json!(new.join("certs/demo/ca.crt")));
        assert_eq!(cert["settings"]["directories"], json!(["/srv/shared"]));
        assert_eq!(read_json(&external)?, ext);
        for k in ["certDir", "certPath", "keyPath"] {
            web[k] = cert[k].clone();
        }
        web["configHash"] = sha(&body).into();
        web["configPath"] = json!(site);
        assert_eq!(read_json(&metadata)?, web);
        assert_eq!(copy.apply(|_| read(&site), |_| Ok(()))?["updated"], 0);

        // A manually edited configuration must not become managed again.
        fs::write(&site, format!("{original}\n# custom"))?;
        copy.apply(|_| read(&site), |_| Ok(()))?;
        assert_eq!(read_json(&metadata)?["configHash"], web["configHash"]);
        Ok(())
    }

    #[test]
    fn reject_ambiguous_references_and_directory_links() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let copy = Copy {
            old: Path::new("/old"),
            new: tmp.path(),
        };
        assert!(copy.config("include /old/nginx/../secret;").is_err());
        assert!(
            copy.config("ssl_certificate /old/certs/$host.crt;")
                .is_err()
        );
        assert!(copy.config("set $path /old/certs/a;").is_err());
        assert_eq!(copy.config("root /old2/certs;")?, "root /old2/certs;");
        mkdir(tmp.path().join("certs"))?;
        std::os::unix::fs::symlink("/does-not-exist", tmp.path().join("certs/demo"))?;
        assert!(copy.apply(|_| Ok(vec![]), |_| Ok(())).is_err());
        Ok(())
    }

    #[test]
    fn require_explicit_matching_destination_before_locking() {
        let args = vec!["--previous-root".into(), "/old".into()];
        assert!(
            rewrite(Flags(&args))
                .unwrap_err()
                .to_string()
                .contains("--expected-root")
        );
        assert!(verify_target(Path::new("/new"), Path::new(crate::DEFAULT_ROOT)).is_err());
        assert!(verify_target(Path::new("/new"), Path::new("/new")).is_ok());
    }
}
