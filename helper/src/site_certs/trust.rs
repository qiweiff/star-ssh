use super::*;
pub(super) fn os_info() -> BTreeMap<String, String> {
    fs::read_to_string("/etc/os-release")
        .unwrap_or_default()
        .lines()
        .filter_map(|line| line.split_once('='))
        .map(|(k, v)| {
            (
                k.to_owned(),
                v.trim_matches(['"', '\'']).to_ascii_lowercase(),
            )
        })
        .collect()
}
fn route(id: &str, like: &str) -> Result<(&'static str, &'static str)> {
    for os in std::iter::once(id).chain(like.split([' ', ',', '\t'])) {
        match os {
            "debian" | "ubuntu" | "alpine" => {
                return Ok(("/usr/local/share/ca-certificates", "update-ca-certificates"));
            }
            "rhel" | "centos" | "fedora" | "rocky" | "almalinux" => {
                return Ok(("/etc/pki/ca-trust/source/anchors", "update-ca-trust"));
            }
            "arch" | "manjaro" => {
                return Ok((
                    "/etc/ca-certificates/trust-source/anchors",
                    "trust extract-compat",
                ));
            }
            _ => {}
        }
    }
    bail!("unsupported linux distribution for trust install: {id}")
}
pub(super) fn handle(cmd: &str, f: Flags) -> Result<Value> {
    let mut os = os_info();
    let id = os.remove("ID").unwrap_or_default();
    let data = match cmd {
        "install" => {
            let b = STANDARD.decode(f.req("--ca-cert")?)?;
            openssl::x509::X509::from_pem(&b).context("invalid CA PEM")?;
            Some(b)
        }
        "check" => None,
        _ => bail!("unknown site-certs trust command: {cmd}"),
    };
    let hash = if let Some(ref b) = data {
        sha(b)
    } else {
        f.req("--ca-fingerprint")?.trim().to_ascii_lowercase()
    };
    ensure!(
        hash.len() == 64 && hash.bytes().all(|c| c.is_ascii_hexdigit()),
        "invalid CA fingerprint"
    );
    let (dir, refresh) = route(&id, &os.remove("ID_LIKE").unwrap_or_default())?;
    let path = Path::new(dir).join(format!("star-ssh-ca-{hash}.crt"));
    if let Some(b) = data {
        fs::create_dir_all(dir)?;
        transaction(|t| {
            t.change(&path, Some(&b), 0o644)?;
            let mut args = refresh.split_whitespace();
            let res = Command::new(args.next().unwrap()).args(args).output()?;
            ensure!(
                res.status.success(),
                "{refresh}: {}",
                String::from_utf8_lossy(&res.stderr)
            );
            Ok(())
        })?
    }
    let installed = if path.try_exists()? {
        Some(sha(read(&path)?))
    } else {
        None
    };
    let matches = installed.as_ref() == Some(&hash);
    let mut result = json!({"trusted":matches,"fingerprintMatches":matches,"installRequiresRootLike":true,"osId":id,"expectedFingerprint":hash,"certPath":path,"refreshCommand":refresh});
    if let Some(value) = installed {
        result["installedFingerprint"] = value.into()
    }
    Ok(result)
}
#[test]
fn detect() {
    assert_eq!(route("os", "rhel fedora").unwrap().1, "update-ca-trust");
    assert!(route("ubuntu", "").unwrap().0.starts_with("/usr"));
    assert!(route("unknown", "").is_err());
}
