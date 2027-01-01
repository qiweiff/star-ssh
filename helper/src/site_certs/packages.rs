use super::*;
use nginx::*;
const PGP: &str = include_str!("../../nginx-keys/nginx.asc");
fn repo(id: &str, ver: &str, code: &str) -> String {
    let mut nums = ver.split('.');
    let major = nums.next().unwrap_or_default();
    let numeric = |x: &str| !x.is_empty() && x.bytes().all(|b| b.is_ascii_digit());
    match id {
        "ubuntu" | "debian" if !code.is_empty() && code.bytes().all(|b| b.is_ascii_lowercase()) => {
            format!("{id}/{code}")
        }
        "rhel" | "centos" | "rocky" | "almalinux" | "ol" if numeric(major) => {
            format!("centos/{major}")
        }
        "amzn" | "sles" if numeric(major) => format!("{id}/{major}"),
        "alpine" if numeric(major) => nums
            .next()
            .filter(|m| numeric(m))
            .map(|m| format!("alpine/v{major}.{m}"))
            .unwrap_or_default(),
        _ => String::new(),
    }
}
pub(super) fn target() -> Value {
    let os = trust::os_info();
    let g = |k: &str| os.get(k).map_or("", String::as_str);
    json!({"platform":if cfg!(target_arch="aarch64"){"linux-arm64"}else{"linux-amd64"},"repository":repo(g("ID"),g("VERSION_ID"),g("VERSION_CODENAME"))})
}
fn keyring() -> Result<Vec<u8>> {
    let mut data = vec![];
    for block in PGP
        .split("-----END PGP PUBLIC KEY BLOCK-----")
        .filter(|p| !p.trim().is_empty())
    {
        let b: String = block
            .lines()
            .filter(|l| !l.starts_with(['-', '=']) && !l.contains(':'))
            .collect();
        data.extend(STANDARD.decode(b)?);
    }
    ensure!(!data.is_empty(), "empty package keyring");
    Ok(data)
}
fn deb_matches(
    release: &str,
    index: &[u8],
    deb: &[u8],
    code: &str,
    arch: &str,
    version: &str,
) -> bool {
    let checksum = sha(index);
    let file = format!("nginx/binary-{arch}/Packages");
    if !release.lines().any(|l| l == format!("Codename: {code}"))
        || !release.lines().any(|l| {
            let p: Vec<_> = l.split_whitespace().collect();
            p.len() == 3 && p[0] == checksum && p[2] == file
        })
    {
        return false;
    }
    let checksum = sha(deb);
    String::from_utf8_lossy(index).split("\n\n").any(|item| {
        let fields: BTreeMap<_, _> = item.lines().filter_map(|l| l.split_once(": ")).collect();
        fields.get("Package") == Some(&"nginx")
            && fields.get("Architecture") == Some(&arch)
            && fields
                .get("Version")
                .is_some_and(|v| v.starts_with(&format!("{version}-")))
            && fields.get("SHA256") == Some(&checksum.as_str())
    })
}
fn unpack(data: &[u8]) -> Result<Vec<u8>> {
    let r: Box<dyn Read> = if data.starts_with(&[31, 139]) {
        Box::new(flate2::read::MultiGzDecoder::new(data))
    } else {
        Box::new(data)
    };
    let mut a = tar::Archive::new(r.take(64 << 20));
    for entry in a.entries()? {
        let mut e = entry?;
        if e.path()? == Path::new("usr/sbin/nginx") || e.path()? == Path::new("./usr/sbin/nginx") {
            ensure!(
                e.header().entry_type().is_file() && (1..=32 << 20).contains(&e.size()),
                "invalid nginx binary"
            );
            let mut b = vec![];
            e.read_to_end(&mut b)?;
            return Ok(b);
        }
    }
    bail!("官方软件包中缺少 nginx 程序")
}
fn official(data: &[u8], ver: &str) -> Result<Vec<u8>> {
    let target = target();
    let (family, code) = s(&target, "repository")
        .split_once('/')
        .context("当前发行版没有对应的官方包，请使用内置版")?;
    let temp = tempfile::tempdir()?;
    let d = temp.path();
    let tool = |cmd: &str, args: &[&str], stdin: &str| -> Result<Vec<u8>> {
        let mut child = Command::new("timeout")
            .arg("40")
            .arg(cmd)
            .args(args)
            .current_dir(d)
            .env("LC_ALL", "C")
            .env("HOME", d)
            .env("GNUPGHOME", d)
            .stdin(if stdin.is_empty() {
                Stdio::null()
            } else {
                File::open(d.join(stdin))?.into()
            })
            .stdout(Stdio::piped())
            .spawn()?;
        let mut b = vec![];
        child
            .stdout
            .take()
            .unwrap()
            .take((64 << 20) + 1)
            .read_to_end(&mut b)?;
        ensure!(
            child.wait()?.success() && b.len() <= 64 << 20,
            "Nginx 官方包校验或解包失败：{cmd}"
        );
        Ok(b)
    };
    match family {
        "debian" | "ubuntu" => {
            let mut a = tar::Archive::new(data);
            for entry in a.entries()? {
                let mut e = entry?;
                let name = e.path()?.to_string_lossy().to_string();
                ensure!(
                    matches!(name.as_str(), "InRelease" | "Packages" | "nginx.deb")
                        && e.header().entry_type().is_file(),
                    "无效的 Nginx 软件包"
                );
                let mut f = File::create_new(d.join(name))?;
                io::copy(&mut e, &mut f)?;
            }
            fs::write(d.join("keys.gpg"), keyring()?)?;
            let release = if std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
                .any(|p| p.join("gpgv").is_file())
            {
                tool(
                    "gpgv",
                    &["--keyring", "./keys.gpg", "--output", "-", "-"],
                    "InRelease",
                )?
            } else {
                tool(
                    "sqv",
                    &[
                        "--keyring",
                        "./keys.gpg",
                        "--cleartext",
                        "--output",
                        "verified",
                        "InRelease",
                    ],
                    "",
                )?;
                read(d.join("verified"))?
            };
            let arch = s(&target, "platform").trim_start_matches("linux-");
            ensure!(
                deb_matches(
                    &String::from_utf8_lossy(&release),
                    &read(d.join("Packages"))?,
                    &read(d.join("nginx.deb"))?,
                    code,
                    arch,
                    ver
                ),
                "Nginx 软件包与官方签名索引不一致，请刷新版本列表"
            );
            unpack(&tool("dpkg-deb", &["--fsys-tarfile", "-"], "nginx.deb")?)
        }
        "centos" | "amzn" | "sles" => {
            fs::write(d.join("nginx.asc"), PGP)?;
            fs::write(d.join("nginx.rpm"), data)?;
            let db = d.join("rpmdb");
            let db = db.to_str().context("invalid rpmdb")?;
            tool("rpmkeys", &["--dbpath", db, "--import", "nginx.asc"], "")?;
            let b = tool(
                "rpmkeys",
                &["--dbpath", db, "--checksig", "--verbose", "nginx.rpm"],
                "",
            )?;
            ensure!(
                Regex::new(r"(?im)signature[^\n]*:\s*OK\s*$")?
                    .is_match(&String::from_utf8_lossy(&b)),
                "Nginx RPM 官方签名验证失败"
            );
            unpack(&tool("rpm2archive", &["-"], "nginx.rpm")?)
        }
        "alpine" => {
            fs::write(
                d.join("nginx_signing.rsa.pub"),
                include_bytes!("../../nginx-keys/nginx_signing.rsa.pub"),
            )?;
            fs::write(d.join("nginx.apk"), data)?;
            tool("apk", &["verify", "--keys-dir", ".", "nginx.apk"], "")?;
            unpack(data)
        }
        _ => bail!("unsupported distribution"),
    }
}
pub(super) fn install(f: Flags) -> Result<()> {
    let file = f.req("--nginx-bin")?;
    ensure!(
        Regex::new("^/var/lib/star-ssh/site-certs/nginx-install-[0-9a-f]{32}$")?.is_match(file),
        "无效的 Nginx 上传路径"
    );
    let result = read(file);
    let _ = remove(file);
    let mut data = result?;
    ensure!(
        sha(&data) == f.req("--sha256")?,
        "Nginx 传输校验失败，请重新下载"
    );
    let ver = f.req("--version")?;
    let src = f.req("--source")?;
    match src {
        "stable" | "mainline" => data = official(&data, ver)?,
        "bundled" | "starssh" => {}
        _ => bail!("未知的 Nginx 安装来源"),
    }
    let dir = base().join("sbin");
    mkdir(&dir)?;
    let staged = tempfile::NamedTempFile::new_in(&dir)?.into_temp_path();
    atomic_write(&staged, &data, 0o700)?;
    ensure!(
        version(&staged)? == format!("nginx/{ver}"),
        "下载的程序与所选 Nginx 版本不一致，已取消安装"
    );
    let running = pid()?.is_some();
    let state = if running {
        service().state()?
    } else {
        String::new()
    };
    ensure!(
        !matches!(state.as_str(), "starting" | "stopping"),
        "Nginx 正在启动或停止，请稍后再试"
    );
    let managed = state == "running";
    let start = || -> Result<()> {
        if !running {
            return Ok(());
        }
        if managed {
            service().start()?
        } else {
            invoke(&bin(), &conf(), &[])?
        }
        for _ in 0..40 {
            sleep(Duration::from_millis(50));
            if let Some(id) = pid()? {
                sleep(Duration::from_millis(150));
                if pid()? == Some(id) {
                    return Ok(());
                }
            }
        }
        bail!("未检测到所选 Nginx 的主进程，请检查错误日志")
    };
    let mut stopped = false;
    let backup = dir.join(format!(".previous-{}", random_id()));
    let mut switched = false;
    let result = transaction(|t| {
        sync(t)?;
        invoke(&staged, &conf(), &["-t"])?;
        if bin().try_exists()? {
            ensure!(
                bin().symlink_metadata()?.is_file(),
                "Nginx 路径不是普通文件"
            );
            fs::hard_link(bin(), &backup)?
        }
        if running {
            check_ports(&wanted(), false)?;
            stop(managed)?;
            stopped = true
        }
        fs::rename(&staged, bin())?;
        switched = true;
        t.put(dir.join("nginx.source"), src)?;
        start()
    });
    if let Err(e) = result {
        if switched {
            if running && (managed || pid()?.is_some()) {
                stop(managed).with_context(|| format!("请检查备份 {}", backup.display()))?
            }
            if backup.exists() {
                fs::rename(&backup, bin())?
            } else {
                remove(bin())?
            }
        }
        remove(&backup)?;
        if stopped {
            start().context("恢复原服务失败")?
        }
        return Err(e);
    }
    remove(backup)
}
#[test]
fn sources() {
    assert_eq!(repo("ubuntu", "1", "jammy"), "ubuntu/jammy");
    assert_eq!(repo("alpine", "3.20.1", ""), "alpine/v3.20");
    assert_eq!(repo("unknown", "1", ""), "");
    assert!(keyring().unwrap().len() > 100);
    assert!(unpack(b"bad").is_err());
}

#[test]
fn deb_index_binding() {
    let data = b"sample deb";
    let index = format!(
        "Package: nginx\nArchitecture: arm64\nVersion: 1.30.0-1~jammy\nSHA256: {}\n",
        sha(data)
    );
    let release = format!(
        "Origin: nginx\r\nCodename: jammy\r\nSHA256:\r\n {} {} nginx/binary-arm64/Packages\r\n",
        sha(&index),
        index.len()
    );
    assert!(deb_matches(
        &release,
        index.as_bytes(),
        data,
        "jammy",
        "arm64",
        "1.30.0"
    ));
    for (code, arch, ver) in [
        ("jammy", "amd64", "1.30.0"),
        ("trixie", "arm64", "1.30.0"),
        ("jammy", "arm64", "1.30.1"),
    ] {
        assert!(!deb_matches(
            &release,
            index.as_bytes(),
            data,
            code,
            arch,
            ver
        ))
    }
    assert!(!deb_matches(
        &release,
        index.as_bytes(),
        b"changed",
        "jammy",
        "arm64",
        "1.30.0"
    ));
    assert!(!deb_matches(
        &release,
        format!("{index} ").as_bytes(),
        data,
        "jammy",
        "arm64",
        "1.30.0"
    ));
}
#[test]
fn accept_only_nginx_binary() -> Result<()> {
    for valid in [false, true] {
        let mut b = tar::Builder::new(Vec::new());
        for file in [
            "etc/nginx/nginx.conf",
            "usr/sbin/nginx-debug",
            "usr/sbin/nginx",
        ] {
            if !valid && file == "usr/sbin/nginx" {
                continue;
            }
            let mut header = tar::Header::new_gnu();
            header.set_size(file.len() as u64);
            header.set_cksum();
            b.append_data(&mut header, file, file.as_bytes())?;
        }
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        gz.write_all(&b.into_inner()?)?;
        let result = unpack(&gz.finish()?);
        if valid {
            assert_eq!(result?, b"usr/sbin/nginx")
        } else {
            assert!(result.is_err())
        }
    }
    Ok(())
}
