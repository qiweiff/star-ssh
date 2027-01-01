use super::*;
use crate::site_certs::{cert_record_path, matching_leaf};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};

const PREFIX: &str = "/run/star-ssh-xray/app/starssh-tls-";
const INVALID: &str = "请选择「证书/网站」中有效的托管证书";
const USED: &str = "Xray-core 正在使用此证书。请在应用商店更换或移除入站证书并应用配置后再试";
pub(super) type Files = BTreeMap<String, Vec<u8>>;
fn managed(name: &str) -> bool {
    name.starts_with("starssh-tls-") && (name.ends_with(".crt") || name.ends_with(".key"))
}
fn entry(path: &Path) -> PathBuf {
    if let Some(name) = path.file_name()
        && let Some(p) = path.parent()
        && let Ok(dir) = p.canonicalize()
    {
        dir.join(name)
    } else {
        path.to_owned()
    }
}
pub fn check_xray_external_certificate_files(paths: &[&Path]) -> Result<()> {
    for p in paths {
        let path = entry(p);
        let Some(name) = path.file_name().and_then(|v| v.to_str()) else {
            continue;
        };
        if managed(name) {
            ensure!(
                path != entry(
                    &remote_data_dir()
                        .join(layout("apps"))
                        .join("xray/active")
                        .join(name)
                ),
                "无法删除 Xray-core 正在使用的证书文件"
            );
        }
        if matches!(name, "server.crt" | "server.key" | "record.json")
            && let Some(parent) = path
                .parent()
                .and_then(Path::file_name)
                .and_then(|s| s.to_str())
        {
            let record = cert_record_path(parent);
            if entry(&record).parent() == path.parent() {
                check_xray_certificate_references(record.parent().context(INVALID)?)?;
            }
        }
    }
    Ok(())
}
pub fn check_xray_certificate_references(cert_dir: &Path) -> Result<()> {
    let base = remote_data_dir().join(layout("apps"));
    let dir = base.join("xray");
    for p in [&base, &dir] {
        if !exists(p)? {
            return Ok(());
        }
        private_program_directory(p, false)?
    }
    let link = dir.join("active");
    if !exists(&link)? {
        return Ok(());
    }
    let release = fs::read_link(link)?;
    ensure!(
        release.to_str().and_then(native::release_version).is_some(),
        "无法核对 Xray 安装记录"
    );
    let active = dir.join(release);
    private_program_directory(&active, false)?;
    for item in fs::read_dir(&active)? {
        let path = item?.path();
        if path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(managed)
            && let Some(id) = path
                .file_stem()
                .and_then(|s| s.to_str())
                .and_then(|s| s.strip_prefix("starssh-tls-"))
            && let Ok(bytes) = B64.decode(id)
            && let Ok(name) = String::from_utf8(bytes)
        {
            ensure!(cert_record_path(&name).parent() != Some(cert_dir), USED);
        }
    }
    let config = dir.join("config.json");
    if exists(&config)? {
        for name in references(&read_file(&config, native::MAX_CONFIG)?)?.values() {
            ensure!(cert_record_path(name).parent() != Some(cert_dir), USED);
        }
    }
    Ok(())
}

pub(super) fn references(data: &[u8]) -> Result<BTreeMap<String, String>> {
    let config: Value =
        serde_json::from_slice(data).map_err(|_| anyhow!("无法读取 TLS 证书引用"))?;
    let mut refs = BTreeMap::new();
    for input in config["inbounds"].as_array().into_iter().flatten() {
        for pair in input["streamSettings"]["tlsSettings"]["certificates"]
            .as_array()
            .into_iter()
            .flatten()
        {
            let crt = pair["certificateFile"].as_str().unwrap_or_default();
            let key = pair["keyFile"].as_str().unwrap_or_default();
            if !crt.starts_with(PREFIX) && !key.starts_with(PREFIX) {
                continue;
            }
            let id = crt
                .strip_prefix(PREFIX)
                .and_then(|s| s.strip_suffix(".crt"))
                .context(INVALID)?;
            ensure!(
                (1..=210).contains(&id.len()) && key == format!("{PREFIX}{id}.key"),
                INVALID
            );
            let name = B64.decode(id).map_err(|_| anyhow!(INVALID))?;
            ensure!(B64.encode(&name) == id, INVALID);
            refs.insert(
                id.to_owned(),
                String::from_utf8(name).map_err(|_| anyhow!(INVALID))?,
            );
        }
    }
    Ok(refs)
}
fn resolve(data: &[u8]) -> Result<Files> {
    let mut files = Files::new();
    for (id, name) in references(data)? {
        managed_data_directory(remote_data_dir(), layout("certs"), false)
            .map_err(|_| anyhow!(INVALID))?;
        let record = cert_record_path(&name);
        let dir = record.parent().context(INVALID)?;
        private_program_directory(dir, false).map_err(|_| anyhow!(INVALID))?;
        let meta: Value =
            serde_json::from_slice(&read_file(&record, 1 << 20)?).map_err(|_| anyhow!(INVALID))?;
        ensure!(
            meta["name"] == name
                && matches!(
                    meta["certType"].as_str(),
                    Some("public" | "selfSigned" | "cloudflareOrigin" | "cluster")
                ),
            INVALID
        );
        let crt = read_file(&dir.join("server.crt"), 1 << 20)?;
        let key = read_file(&dir.join("server.key"), 1 << 20)?;
        matching_leaf(std::str::from_utf8(&crt)?, std::str::from_utf8(&key)?)
            .map_err(|_| anyhow!("托管证书与私钥不匹配"))?;
        files.insert(format!("starssh-tls-{id}.crt"), crt);
        files.insert(format!("starssh-tls-{id}.key"), key);
    }
    Ok(files)
}
fn assets(dir: &Path) -> Result<Vec<String>> {
    let mut names = vec![];
    for item in fs::read_dir(dir)? {
        if let Ok(name) = item?.file_name().into_string()
            && managed(&name)
        {
            names.push(name)
        }
    }
    Ok(names)
}
pub(super) fn write(dir: &Path, files: &Files) -> Result<()> {
    for (name, data) in files {
        atomic_write(dir.join(name), data, 0o644)?;
    }
    for name in assets(dir)? {
        if !files.contains_key(&name) {
            fs::remove_file(dir.join(name))?;
        }
    }
    Ok(())
}
pub(super) fn deploy(dir: &Path, files: &Option<Files>) -> Result<Option<Files>> {
    let Some(files) = files else { return Ok(None) };
    let mut old = Files::new();
    for name in assets(dir)? {
        let bytes = read_file(&dir.join(&name), 1 << 20)?;
        old.insert(name, bytes);
    }
    if let Err(e) = write(dir, files) {
        write(dir, &old).context("恢复原 TLS 证书失败")?;
        return Err(e);
    }
    Ok(Some(old))
}
pub(super) fn stage(bin: &Path, data: &[u8]) -> Result<(Option<tempfile::TempDir>, Files)> {
    let files = resolve(data)?;
    if files.is_empty() {
        return Ok((None, files));
    }
    let temp = tempfile::Builder::new()
        .prefix(".tls-test-")
        .tempdir_in(bin.parent().context(INVALID)?)?;
    let dir = temp.path();
    for asset in ["xray", "geoip.dat", "geosite.dat"] {
        fs::hard_link(bin.join(asset), dir.join(asset))?;
    }
    write(dir, &files)?;
    let mut test: Value = serde_json::from_slice(data)?;
    // Re-serialize only the isolated test copy. Escaped slashes must map
    // to the verifier's private mount too.
    for input in test["inbounds"].as_array_mut().into_iter().flatten() {
        if let Some(certs) = input
            .pointer_mut("/streamSettings/tlsSettings/certificates")
            .and_then(Value::as_array_mut)
        {
            for cert in certs {
                for k in ["certificateFile", "keyFile"] {
                    if let Some(s) = cert[k].as_str().and_then(|p| p.strip_prefix(PREFIX)) {
                        cert[k] = json!(format!("/run/star-ssh-xray-check/app/starssh-tls-{s}"))
                    }
                }
            }
        }
    }
    atomic_write(dir.join("test.json"), &serde_json::to_vec(&test)?, 0o644)?;
    fs::set_permissions(dir, Permissions::from_mode(0o755))?;
    Ok((Some(temp), files))
}
