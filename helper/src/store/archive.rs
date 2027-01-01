//! Extract only the explicitly required assets. Nothing in either archive
//! chooses a destination directory, permissions, links or a config file.
use super::*;
use std::io::Cursor;

pub(super) const MAX: u64 = 64 << 20;
fn elf(header: &[u8], arch: &str) -> bool {
    let machine = match arch {
        "amd64" => 62,
        "arm64" => 183,
        _ => return false,
    };
    header.len() >= 64
        && header.starts_with(b"\x7fELF\x02\x01")
        && matches!(header[16], 2 | 3)
        && header[17] == 0
        && header[18] == machine
        && header[19] == 0
        && header[24..32] != [0; 8]
}
pub(super) fn verify(data: &[u8], arch: &str) -> Result<()> {
    ensure!(elf(data, arch), "请检查 Linux 程序及服务器架构");
    Ok(())
}
fn extract_file(reader: impl Read, size: u64, path: &Path, arch: Option<&str>) -> Result<()> {
    ensure!((1..=MAX).contains(&size), "安装包内容异常");
    let mut input = reader.take(size + 1);
    let mut dest = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    let mode = if let Some(arch) = arch {
        let mut header = [0; 64];
        input.read_exact(&mut header)?;
        verify(&header, arch)?;
        dest.write_all(&header)?;
        0o755
    } else {
        0o644
    };
    io::copy(&mut input, &mut dest)?;
    ensure!(dest.metadata()?.len() == size, "安装包解压失败");
    dest.set_permissions(Permissions::from_mode(mode))?;
    Ok(())
}
pub(super) fn xray(data: &[u8], dir: &Path, arch: &str) -> Result<()> {
    let mut zip = zip::ZipArchive::new(Cursor::new(data)).context("无效的 Xray 压缩包")?;
    // zip 2 indexes entries by name, silently collapsing duplicates. Check
    // the central-directory count before extracting any executable.
    let end = data
        .len()
        .checked_sub(22 + zip.comment().len())
        .context("安装包内容异常")?;
    ensure!(
        &data[end..end + 4] == b"PK\x05\x06"
            && u16::from_le_bytes([data[end + 10], data[end + 11]]) as usize == zip.len(),
        "安装包内容异常"
    );
    let mut found = HashSet::new();
    for i in 0..zip.len() {
        let f = zip.by_index(i)?;
        let name = f.name().to_owned();
        if !matches!(name.as_str(), "xray" | "geoip.dat" | "geosite.dat") {
            continue;
        }
        ensure!(
            found.insert(name.clone())
                && f.is_file()
                && f.unix_mode()
                    .is_none_or(|m| matches!(m & 0o170000, 0 | 0o100000)),
            "安装包内容异常"
        );
        let size = f.size();
        extract_file(f, size, &dir.join(&name), (name == "xray").then_some(arch))?;
    }
    ensure!(found.len() == 3, "安装包缺少程序或地理数据");
    fs::set_permissions(dir, Permissions::from_mode(0o755))?;
    Ok(())
}
pub(super) fn frp(data: &[u8], dir: &Path, version: &str, arch: &str) -> Result<()> {
    const BAD: &str = "frp 压缩包内容异常或与服务器架构不匹配";
    let mut input = flate2::read::MultiGzDecoder::new(data).take(3 * MAX);
    let prefix = format!("frp_{version}_linux_{arch}/");
    let mut found = HashSet::new();
    {
        let mut archive = tar::Archive::new(&mut input);
        for (i, file) in archive.entries()?.enumerate() {
            ensure!(i < 32, BAD);
            let f = file?;
            let full = String::from_utf8(f.path_bytes().to_vec())?;
            let name = full.strip_prefix(&prefix).context(BAD)?;
            let ty = f.header().entry_type();
            if ty.is_dir() && name.is_empty() {
                continue;
            }
            let size = f.size();
            ensure!(
                ty.is_file() && (1..=MAX).contains(&size) && found.insert(name.to_owned()),
                BAD
            );
            match name {
                "LICENSE" | "frpc.toml" | "frps.toml" => continue,
                "frps" | "frpc" => extract_file(f, size, &dir.join(name), Some(arch))?,
                _ => bail!(BAD),
            }
        }
    }
    io::copy(&mut input, &mut io::sink())?;
    ensure!(
        input.limit() != 0 && found.contains("frpc") && found.contains("frps"),
        BAD
    );
    fs::set_permissions(dir, Permissions::from_mode(0o755))?;
    Ok(())
}
