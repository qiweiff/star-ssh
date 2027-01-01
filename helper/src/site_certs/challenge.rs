use super::*;
use nginx::*;
fn dir() -> PathBuf {
    root("acme").join("http-01/.well-known/acme-challenge")
}
fn prepare() -> Result<()> {
    let path = dir();
    mkdir(&path)?;
    for p in path.ancestors().take(4) {
        ensure!(
            p.symlink_metadata()?.is_dir(),
            "invalid challenge directory"
        );
        fs::set_permissions(p, fs::Permissions::from_mode(0o755))?
    }
    Ok(())
}
fn snippet_path() -> PathBuf {
    base().join("conf/acme-challenge.inc")
}
pub(super) fn include() -> String {
    format!("    include {};", quote(&snippet_path().to_string_lossy()))
}
pub(super) fn dedicated(n: &str) -> PathBuf {
    configs().join(format!("acme-{}.conf", sanitize_name(n)))
}
pub(super) fn snippet(t: &mut Changes) -> Result<()> {
    prepare()?;
    let alias = quote(&format!("{}/", dir().display()));
    t.put(snippet_path(),format!("# star-ssh managed - ACME HTTP-01\nlocation ^~ /.well-known/acme-challenge/ {{\n    alias {alias};\n    default_type text/plain;\n}}\n"))
}
type Block = (std::ops::Range<usize>, Vec<String>, Vec<u16>);
pub(super) fn blocks(raw: &str) -> Result<Vec<Block>> {
    let re = Regex::new(
        r###"#[^\r\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[{};]|(?:\$\{[^}\r\n]*\}|\\.|[^\s{};#"'\\])+"###,
    )?;
    let mut out = vec![];
    let mut depth = 0;
    let mut active = None;
    let mut names = vec![];
    let mut ports = vec![];
    let mut words = vec![];
    for t in re.find_iter(raw) {
        match t.as_str() {
            "{" => {
                depth += 1;
                if words == ["server"] {
                    active = Some((depth, t.end()))
                }
                words.clear()
            }
            "}" => {
                if let Some((level, start)) = active
                    && depth == level
                {
                    out.push((
                        start..t.start(),
                        std::mem::take(&mut names),
                        std::mem::take(&mut ports),
                    ));
                    active = None
                }
                depth -= 1;
                words.clear()
            }
            ";" => {
                if active.is_some_and(|(level, _)| level == depth) && words.len() >= 2 {
                    match words[0] {
                        "listen" if !words.contains(&"ssl") && !words.contains(&"quic") => {
                            if let Ok(p) = port(words[1].rsplit(':').next().unwrap_or_default()) {
                                ports.push(p)
                            }
                        }
                        "server_name" => {
                            names.extend(words[1..].iter().map(|word| word.to_ascii_lowercase()))
                        }
                        _ => {}
                    }
                }
                words.clear();
            }
            v if v.starts_with('#') => {}
            v => words.push(v.trim_matches(['"', '\''])),
        }
    }
    Ok(out)
}
pub(super) fn configure(
    n: &str,
    hosts: &[String],
    p: u16,
    start: bool,
    repair: bool,
) -> Result<Value> {
    check_name(n)?;
    ensure!(
        !hosts.is_empty()
            && hosts.iter().all(|n| !n.is_empty()
                && n.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b".:-_".contains(&c))),
        "invalid HTTP domain"
    );
    let _lock = nginx_lock()?;
    if start {
        check_ports(&[SocketAddr::from(([127, 0, 0, 1], p))], false)?
    }
    let mut v = json!({"name":n,"domains":hosts,"httpPort":p,"configPath":dedicated(n)});
    transaction(|t| {
        let mut remaining = hosts.to_vec();
        let mut changed = false;
        for file in config_files()? {
            let Some(stem) = file
                .file_stem()
                .and_then(|x| x.to_str())
                .filter(|x| !x.starts_with("acme-"))
            else {
                continue;
            };
            let mut body = text(&file)?;
            let hash = sha(&body);
            for (range, names, ports) in blocks(&body)?.into_iter().rev() {
                if !ports.contains(&p) || !hosts.iter().any(|h| names.contains(&h.to_lowercase())) {
                    continue;
                }
                remaining.retain(|h| !names.contains(&h.to_lowercase()));
                if v["attachedTo"].is_null() {
                    v["attachedTo"] = json!(file)
                }
                if !body[range.clone()].contains("acme-challenge") {
                    body.insert_str(range.start, &format!("\n{}\n", include()))
                }
            }
            if sha(&body) != hash {
                changed = true;
                t.put(&file, &body)?;
                if let Ok(mut site) = website::record(stem)
                    && site["configHash"] == hash
                {
                    site["configHash"] = sha(&body).into();
                    website::save(t, &mut site)?
                }
            }
        }
        if remaining.is_empty() {
            if dedicated(n).exists() {
                t.delete(dedicated(n))?;
                changed = true
            }
            v["configPath"] = v["attachedTo"].clone();
        } else if !repair {
            let body = format!(
                "# star-ssh managed - ACME HTTP-01 for {n}\nserver {{\n    listen {p};\n    server_name {};\n\n{}\n\n    location / {{\n        return 404;\n    }}\n}}\n",
                remaining.join(" "),
                include()
            );
            t.put(dedicated(n), body)?;
            changed = true
        }
        if changed || !repair {
            snippet(t)?;
            if start || repair {
                activate(start)?
            } else {
                test()?
            }
        }
        Ok(v)
    })
}
pub(super) fn set(n: &str, token: &str, data: Option<&[u8]>) -> Result<Value> {
    ensure!(
        !token.is_empty()
            && token.len() <= 255
            && token
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
            && !token.contains("..")
            && token != ".",
        "invalid challenge token"
    );
    let file = dir().join(token);
    if let Some(bytes) = data {
        ensure!(!bytes.is_empty(), "missing challenge content");
        prepare()?;
        atomic_write(&file, bytes, 0o644)?
    } else {
        remove(&file)?
    }
    Ok(json!({"name":n,"token":token,"path":file,"exists":data.is_some()}))
}
pub(super) fn handle(cmd: &str, f: Flags) -> Result<Value> {
    let n = sanitize_name(f.req("--name")?);
    let token = f.get("--token");
    match cmd {
        "challenge-config" => configure(
            &n,
            &f.list("--domains"),
            f.port("--http-port")?,
            false,
            false,
        ),
        "challenge-set" => {
            let data = if f.has("--content-base64") {
                STANDARD.decode(f.req("--content-base64")?)?
            } else {
                f.req("--content")?.as_bytes().to_owned()
            };
            set(&n, token, Some(&data))
        }
        "challenge-clear" if token.is_empty() => {
            if dir().try_exists()? {
                fs::remove_dir_all(dir())?
            }
            Ok(json!({"name":n,"path":dir(),"exists":false}))
        }
        _ => set(&n, token, None),
    }
}
#[test]
fn server_matching() {
    let v=blocks("# server { }\nserver { listen [::]:80; server_name a b;location / { return 404; } } server {listen 443 ssl; server_name b;}").unwrap();
    assert_eq!(v.len(), 2);
    assert_eq!(v[0].1, ["a", "b"]);
    assert_eq!(v[0].2, [80]);
    assert!(v[1].2.is_empty());
    assert!(set("test", "../a", None).is_err())
}
