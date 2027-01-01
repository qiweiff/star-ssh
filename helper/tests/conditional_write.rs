//! The desktop client still embeds the shell writer. Preserve its concurrency
//! regression tests alongside the helper even though the helper no longer
//! installs boot hooks through a user's crontab.
use base64::{Engine, engine::general_purpose::STANDARD};
use std::{
    fs,
    io::Write,
    os::unix::fs::{PermissionsExt, symlink},
    process::{Command, Stdio},
};

#[test]
fn competing_edits_preserve_permissions_and_trailing_bytes() -> anyhow::Result<()> {
    for mode in ["file", "crontab"] {
        let dir = tempfile::tempdir()?;
        let file = dir.path().join("current config");
        fs::write(&file, "# original\n\n")?;
        fs::set_permissions(&file, fs::Permissions::from_mode(0o640))?;
        symlink(&file, dir.path().join("link"))?;
        let fake = dir.path().join("crontab");
        fs::write(
            &fake,
            "#!/bin/sh\ncase $1 in\n-l) cat \"$TEST_CRONTAB\";;\n-) cat > \"$TEST_CRONTAB\";;\n-r) rm \"$TEST_CRONTAB\";;\n*) exit 1;;\nesac\n",
        )?;
        fs::set_permissions(&fake, fs::Permissions::from_mode(0o700))?;
        let start = |before: &str, after: &str| -> anyhow::Result<_> {
            let mut child = Command::new("sh")
                .current_dir(dir.path())
                .args([
                    "-c",
                    include_str!("../conditional_write.sh"),
                    "test",
                    mode,
                    if mode == "file" { "./link" } else { "" },
                ])
                .env("PATH", format!("{}:/usr/bin:/bin", dir.path().display()))
                .env("TEST_CRONTAB", &file)
                .stdin(Stdio::piped())
                .spawn()?;
            writeln!(
                child.stdin.take().unwrap(),
                "{}\n{}",
                STANDARD.encode(before),
                STANDARD.encode(after)
            )?;
            Ok(child)
        };
        let mut one = start("# original\n\n", "one\n")?;
        let mut two = start("# original\n\n", "two\n")?;
        let mut results = [one.wait()?.code(), two.wait()?.code()];
        results.sort();
        assert_eq!(results, [Some(0), Some(73)]);
        let result = fs::read_to_string(&file)?;
        assert!(matches!(result.as_str(), "one\n" | "two\n"));
        assert!(start("# original\n\n", &result)?.wait()?.success());
        assert_eq!(start(result.trim_end(), "wrong")?.wait()?.code(), Some(73));
        if mode == "crontab" {
            assert!(start(&result, "")?.wait()?.success());
            assert!(!file.try_exists()?);
        } else {
            assert!(dir.path().join("link").is_symlink());
            assert_eq!(file.metadata()?.permissions().mode() & 0o777, 0o640);
        }
    }
    Ok(())
}
