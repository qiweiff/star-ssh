use super::*;
use nginx::*;
const PREFIX: &str = "_star-ssh-upstream-";
const HEADER: &str = "# star-ssh managed upstream\n# revision: ";
pub(super) fn valid_name(n: &str) -> bool {
    Regex::new("^[a-z][a-z0-9_-]{0,62}$").unwrap().is_match(n)
}
pub(super) fn path(n: &str) -> PathBuf {
    configs().join(format!("{PREFIX}{n}.conf"))
}
pub(super) fn node(x: &str) -> Result<String> {
    let (endpoint, weight) = match x.split_once(',') {
        Some((v, w)) => (v, port(w.trim())?),
        None => (x, 1),
    };
    let (h, p) = endpoint
        .trim()
        .rsplit_once(':')
        .context("expected a backend address in HOST:PORT form")?;
    let p = port(p)?;
    let host = h.to_ascii_lowercase();
    let mut address = if let Ok(a) = endpoint.trim().parse::<SocketAddr>() {
        ensure!(!h.contains('%'), "invalid upstream address");
        SocketAddr::new(a.ip().to_canonical(), p).to_string()
    } else {
        ensure!(
            valid_host(host.strip_suffix('.').unwrap_or(&host)),
            "invalid upstream hostname"
        );
        format!("{host}:{p}")
    };
    if weight > 1 {
        address.push_str(&format!(",{weight}"))
    }
    Ok(address)
}
fn nodes<'a>(raw: impl IntoIterator<Item = &'a str>) -> Result<Vec<String>> {
    let mut seen = BTreeSet::new();
    let mut out = vec![];
    for value in raw {
        let n = node(value)?;
        ensure!(
            seen.insert(n.split(',').next().unwrap().to_owned()),
            "duplicate upstream server"
        );
        out.push(n)
    }
    ensure!(!out.is_empty(), "apply requires at least one --server");
    Ok(out)
}
fn absent(n: &str) -> Value {
    json!({"name":n,"exists":false,"revision":"absent","algorithm":"round_robin","servers":[]})
}
fn render(v: &Value) -> Result<String> {
    let mut text = format!(
        "{HEADER}{}\nupstream {} {{\n",
        s(v, "revision"),
        s(v, "name")
    );
    if v["algorithm"] != "round_robin" {
        text += &format!("    {};\n", s(v, "algorithm"))
    }
    for server in strings(&v["servers"])? {
        text += &format!("    server {};\n", server.replace(',', " weight="))
    }
    Ok(text + "}\n")
}
fn parse(n: &str, raw: &str) -> Result<Value> {
    let (rev, body) = raw
        .strip_prefix(HEADER)
        .and_then(|r| r.split_once('\n'))
        .context("unmanaged upstream")?;
    ensure!(
        rev.len() == 32 && rev.chars().all(|c| c.is_ascii_hexdigit()),
        "invalid upstream revision"
    );
    let mut lines = body.lines().skip(1).peekable();
    let alg = match lines.peek() {
        Some(&"    least_conn;") | Some(&"    ip_hash;") => {
            lines.next().unwrap().trim().trim_end_matches(';')
        }
        _ => "round_robin",
    };
    let values: Vec<_> = lines
        .take_while(|l| *l != "}")
        .map(|l| {
            l.trim()
                .trim_start_matches("server ")
                .trim_end_matches(';')
                .replace(" weight=", ",")
        })
        .collect();
    let v = json!({"name":n,"exists":true,"revision":rev,"algorithm":alg,"servers":nodes(values.iter().map(String::as_str))?});
    ensure!(render(&v)? == raw, "unmanaged upstream config");
    Ok(v)
}
fn validate(n: &str, content: Option<&str>) -> Result<()> {
    let target = path(n);
    let base = text(conf())?;
    let include = "include conf.d/*.conf;";
    ensure!(
        base.contains(include),
        "StarSSH Nginx config is missing {include}"
    );
    let mut candidate = tempfile::NamedTempFile::new_in(configs())?;
    let mut files: BTreeSet<_> = config_files()?.into_iter().collect();
    if let Some(data) = content {
        candidate.write_all(data.as_bytes())?;
        files.insert(target.clone());
    } else {
        files.remove(&target);
        for site in website::records()? {
            ensure!(
                site["type"] != "proxy"
                    || !s(&site, "target")
                        .split('/')
                        .next()
                        .unwrap()
                        .eq_ignore_ascii_case(n),
                "网站 {} 正在使用负载均衡组 {n}",
                s(&site, "name")
            )
        }
        let re = Regex::new(&format!(
            r#"(?mi)(?:^|[;{{}}])\s*proxy_pass\s+["']?https?://{n}(?:/|[;"'\s])"#
        ))?;
        ensure!(!re.is_match(&base), "配置正在引用负载均衡组 {n}");
        for file in &files {
            ensure!(
                !re.is_match(&text(file)?),
                "配置 {} 正在引用负载均衡组 {n}",
                file.display()
            )
        }
    }
    let mut includes = String::new();
    for p in files {
        let p = if p == target {
            candidate.path()
        } else {
            p.as_path()
        };
        includes += &format!("include {};\n", quote(&p.to_string_lossy()))
    }
    let mut testfile = tempfile::NamedTempFile::new_in(conf().parent().unwrap())?;
    testfile.write_all(base.replacen(include, &includes, 1).as_bytes())?;
    invoke(&bin(), testfile.path(), &["-t"])
}
pub(super) fn handle(args: &[String]) -> Result<Value> {
    let (action, args) = args.split_first().context("missing upstream action")?;
    let action = action.as_str();
    let mut it = args.iter();
    let mut servers = vec![];
    let (mut n, mut alg, mut rev, mut allow) = ("", "", "", false);
    while let Some(key) = it.next() {
        match key.as_str() {
            "--json" => continue,
            "--allow-stopped" if action == "apply" => allow = true,
            "--name" if action != "list" => n = it.next().context("missing name")?,
            "--expected-revision" if matches!(action, "apply" | "delete") => {
                rev = it.next().context("missing revision")?
            }
            "--algorithm" if action == "apply" => alg = it.next().context("missing algorithm")?,
            "--server" if action == "apply" => {
                servers.push(it.next().context("missing server")?.as_str())
            }
            _ => bail!("unexpected argument {key}"),
        }
    }
    let _lock = nginx_lock()?;
    if action == "list" {
        let mut v = vec![];
        for file in config_files()? {
            if let Some(k) = file
                .file_stem()
                .and_then(|x| x.to_str())
                .and_then(|x| x.strip_prefix(PREFIX))
                .filter(|x| valid_name(x))
            {
                v.push(parse(k, &text(&file)?)?)
            }
        }
        return Ok(v.into());
    }
    ensure!(valid_name(n), "invalid upstream name");
    let file = path(n);
    let old = if file.try_exists()? {
        parse(n, &text(&file)?)?
    } else {
        absent(n)
    };
    if action == "status" {
        return Ok(old);
    }
    ensure!(
        rev.is_empty() || old["revision"] == rev,
        "upstream revision conflict: expected {rev}, found {}",
        s(&old, "revision")
    );
    let mut live = pid()?;
    let mut next = old.clone();
    transaction(|t| {
        match action {
            "apply" => {
                ensure!(
                    matches!(alg, "" | "least_conn" | "round_robin" | "ip_hash"),
                    "unknown upstream algorithm"
                );
                let servers = nodes(servers)?;
                ensure!(allow || live.is_some(), "StarSSH Nginx is not running");
                if !alg.is_empty() {
                    next["algorithm"] = alg.into()
                }
                next["servers"] = json!(servers);
                if next != old {
                    next["revision"] = random_id().into();
                    next["exists"] = true.into();
                    let content = render(&next)?;
                    validate(n, Some(&content))?;
                    t.put(file, content)?
                } else {
                    test()?
                }
            }
            "delete" if yes(&old, "exists") => {
                next = absent(n);
                validate(n, None)?;
                t.delete(file)?
            }
            "delete" => {
                live = None;
                return Ok(());
            }
            _ => bail!("unknown upstream action"),
        }
        if live.is_some() {
            reload()?
        }
        Ok(())
    })?;
    Ok(
        json!({"previous":old,"current":next,"nginxPid":live.unwrap_or_default(),"reloadRequested":live.is_some()}),
    )
}
#[test]
fn upstream() {
    assert!(nodes(["Example.com:80,1", "example.com:80,2"]).is_err());
    assert!(node("localhost:0").is_err());
    assert!(node("a:1;").is_err());
    let v = json!({"name":"demo","exists":true,"revision":random_id(),"algorithm":"least_conn","servers":["[::1]:443,2","foo:80"]});
    let b = render(&v).unwrap();
    assert_eq!(parse("demo", &b).unwrap(), v);
    assert!(parse("demo", &(b.clone() + "# manual")).is_err());
}
