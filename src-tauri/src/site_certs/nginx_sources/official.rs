use super::{
    digest, download, sort_versions, Catalog, Choice, Entry, PackageSource, Source, Target,
    MAX_DOWNLOAD,
};
use regex::Regex;
use reqwest::{redirect::Policy, Client};
use semver::Version;
use std::time::Duration;

const INDEX_LIMIT: u64 = 8 * 1024 * 1024;

struct Repository {
    base: String,
    index: String,
    release: Option<String>,
    filename: Regex,
}

fn repository(target: &Target, source: Source) -> Result<Repository, String> {
    let arch = target.arch()?;
    let cpu = if arch == "amd64" { "x86_64" } else { "aarch64" };
    let (os, release) = target.repository.split_once('/').unwrap_or_default();
    let root = match source {
        Source::Stable => "https://nginx.org/packages",
        Source::Mainline => "https://nginx.org/packages/mainline",
        _ => return Err("不支持的 Nginx 版本通道".into()),
    };
    let ver = r"([1-9][0-9]*\.[0-9]+\.[0-9]+)";
    let valid = |pattern: &str| Regex::new(pattern).unwrap().is_match(release);
    let (base, index, signed, pattern) = match os {
        "debian" | "ubuntu" if valid("^[a-z]{1,32}$") => {
            let dist = format!("{root}/{os}/dists/{release}");
            (
                format!("{root}/{os}/pool/nginx/n/nginx"),
                format!("{dist}/nginx/binary-{arch}/Packages"),
                Some(format!("{dist}/InRelease")),
                format!(r"^nginx_{ver}-[0-9]+~{release}_{arch}\.deb$"),
            )
        }
        "centos" | "amzn" | "sles" if valid("^[0-9]{1,4}$") => {
            let dir = format!("{root}/{os}/{release}/{cpu}/RPMS/");
            let os = if os == "centos" { "el" } else { os };
            (
                dir.trim_end_matches('/').to_owned(),
                dir,
                None,
                format!(r"^nginx-{ver}-[0-9]+\.{os}{release}\.ngx\.{cpu}\.rpm$"),
            )
        }
        "alpine" if valid(r"^v[0-9]+\.[0-9]+$") => {
            let dir = format!("{root}/{os}/{release}/main/{cpu}/");
            (
                dir.trim_end_matches('/').to_owned(),
                dir,
                None,
                format!(r"^nginx-{ver}-r[0-9]+\.apk$"),
            )
        }
        _ => return Err("未找到适配此发行版的官方软件源，请选择内置版或 StarSSH 独立版。".into()),
    };
    Ok(Repository {
        base,
        index,
        release: signed,
        filename: Regex::new(&pattern).map_err(|_| "无效的软件源")?,
    })
}

struct Package {
    choice: Choice,
    hash: Option<String>,
}

fn packages(repo: &Repository, source: Source, index: &str) -> Vec<Package> {
    let mut items = Vec::new();
    let mut add = |file: &str, hash: Option<String>| {
        let Some(c) = repo.filename.captures(file) else {
            return;
        };
        let Ok(v) = Version::parse(&c[1]) else { return };
        // StarSSH emits "http2 on" (introduced in 1.25.1).
        if v < Version::new(1, 25, 1) {
            return;
        }
        let choice = Choice {
            source,
            version: v.to_string(),
            id: file.to_owned(),
        };
        items.push(Package { choice, hash })
    };
    if repo.release.is_some() {
        for block in index.split("\n\n") {
            let field = |name: &str| block.lines().find_map(|line| line.strip_prefix(name));
            if field("Package: ") != Some("nginx") {
                continue;
            }
            if let (Some(file), Some(hash)) =
                (field("Filename: pool/nginx/n/nginx/"), field("SHA256: "))
            {
                add(file, Some(hash.into()))
            }
        }
    } else {
        for (file, _) in index
            .split("href=\"")
            .skip(1)
            .filter_map(|s| s.split_once('"'))
        {
            add(file, None)
        }
    }
    items
}

fn client() -> Result<Client, String> {
    Client::builder()
        .user_agent("StarSSH")
        .https_only(true)
        .connect_timeout(Duration::from_secs(10))
        .redirect(Policy::none())
        .build()
        .map_err(|_| "无法初始化 Nginx 官方源下载".into())
}

async fn channel(client: &Client, target: &Target, source: Source) -> Result<Vec<Entry>, String> {
    let repo = repository(target, source)?;
    let index = download(client, &repo.index, INDEX_LIMIT).await?;
    let mut entries: Vec<_> = packages(&repo, source, &String::from_utf8_lossy(&index))
        .into_iter()
        .map(|pkg| Entry {
            choice: pkg.choice,
            cached: false,
        })
        .collect();
    if entries.is_empty() {
        return Err("未找到匹配当前系统和架构的官方包。".into());
    }
    sort_versions(&mut entries);
    entries.truncate(8);
    Ok(entries)
}

pub(super) async fn list(target: &Target) -> Result<Catalog, String> {
    let client = client()?;
    let (stable, mainline) = tokio::join!(
        channel(&client, target, Source::Stable),
        channel(&client, target, Source::Mainline)
    );
    let mut catalog = Catalog::default();
    for (name, result) in [("稳定版", stable), ("主线版", mainline)] {
        match result {
            Ok(entries) => catalog.entries.extend(entries),
            Err(message) => catalog.warning = Some(format!("{name}暂不可用。{message}")),
        }
    }
    if catalog.entries.is_empty() {
        return Err(catalog.warning.unwrap_or_default());
    }
    Ok(catalog)
}

fn deb_payload(release: &[u8], index: &[u8], deb: &[u8]) -> Result<Vec<u8>, String> {
    let mut builder = tar::Builder::new(Vec::new());
    for (name, bytes) in [
        ("InRelease", release),
        ("Packages", index),
        ("nginx.deb", deb),
    ] {
        let mut h = tar::Header::new_gnu();
        h.set_mode(0o600);
        h.set_size(bytes.len() as u64);
        builder
            .append_data(&mut h, name, bytes)
            .map_err(|_| "无法打包 Nginx 校验文件")?;
    }
    builder
        .into_inner()
        .map_err(|_| "生成 Nginx 安装文件失败".into())
}

pub(super) async fn prepare(target: &Target, choice: &Choice) -> Result<PackageSource, String> {
    let client = client()?;
    let repo = repository(target, choice.source)?;
    // Re-resolve against the target's trusted origin. Never fetch a URL supplied by the renderer.
    let index = download(&client, &repo.index, INDEX_LIMIT).await?;
    let pkg = packages(&repo, choice.source, &String::from_utf8_lossy(&index))
        .into_iter()
        .find(|p| p.choice == *choice)
        .ok_or("所选版本已下架或与此服务器不匹配，请刷新列表。")?;
    let url = format!("{}/{}", repo.base, pkg.choice.id);
    if let Some(release) = repo.release {
        let signature = download(&client, &release, 256 * 1024).await?;
        return Ok(PackageSource::Remote {
            client,
            url,
            limit: MAX_DOWNLOAD,
            check: Some(Box::new(move |data, step| {
                if pkg.hash != Some(digest(&data)) {
                    return Err("Nginx 下载校验失败，请刷新列表后重试。".into());
                }
                step("正在打包 Nginx 安装包和验签文件", None);
                deb_payload(&signature, &index, &data)
            })),
        });
    }
    // RPM and APK carry their own signatures, which the helper checks before extraction.
    Ok(PackageSource::Remote {
        client,
        url,
        limit: MAX_DOWNLOAD,
        check: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(repository: &str) -> Target {
        Target {
            platform: "linux-amd64".into(),
            repository: repository.into(),
        }
    }

    #[test]
    fn only_matching_official_packages_are_offered() {
        let repo = repository(&target("debian/trixie"), Source::Mainline).unwrap();
        assert_eq!(
            repo.index,
            "https://nginx.org/packages/mainline/debian/dists/trixie/nginx/binary-amd64/Packages"
        );
        let index = [
            "nginx_1.31.1-1~trixie_amd64.deb",
            "nginx_1.30.1-1~trixie_arm64.deb",
            "../nginx_1.29.1-1~trixie_amd64.deb",
            "nginx_1.24.0-1~trixie_amd64.deb",
        ]
        .map(|f| format!("Package: nginx\nFilename: pool/nginx/n/nginx/{f}\nSHA256: hash"))
        .join("\n\n");
        let found = packages(&repo, Source::Mainline, &index);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].choice.version, "1.31.1");
        assert!(repository(&target("ubuntu/../../../other"), Source::Stable).is_err());
        assert!(repository(&target("alpine/v3.24"), Source::Bundled).is_err());
        for (os, file) in [
            ("centos/9", "nginx-1.30.2-1.el9.ngx.x86_64.rpm"),
            ("amzn/2023", "nginx-1.30.0-1.amzn2023.ngx.x86_64.rpm"),
            ("sles/15", "nginx-1.30.1-1.sles15.ngx.x86_64.rpm"),
            ("alpine/v3.23", "nginx-1.30.4-r2.apk"),
        ] {
            let repo = repository(&target(os), Source::Stable).unwrap();
            let items = packages(
                &repo,
                Source::Stable,
                &format!(r#"<a href="{file}">nginx</a><a href="https://example.test/{file}"></a>"#),
            );
            assert_eq!(items.len(), 1);
        }
    }
}
