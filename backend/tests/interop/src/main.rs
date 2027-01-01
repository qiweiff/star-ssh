mod changes;
mod factor;

use anyhow::{bail, ensure, Context, Result};
use changes::{batch, pull, push};
use factor::Factor;
use serde_json::json;
use std::{
    env,
    path::{Path, PathBuf},
};
use sync_interop::{crypto, Server, User};

fn transitions(previous: &Path, candidate: &Path) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut alice = User::new("mixed+qa@example.com")?;
    let bob = User::new("new-server-user")?;
    let old_docs = json!({
        "script:first":{"name":"测试","body":"echo first"},
        "group:group-1":{"name":"test"},
        "connection:host.1":{"name":"QA"},
        "ca:one":1,
        "recent:connections":["host.1"],
        format!("mcp:{}","a".repeat(64)):{"deleted":true}
    });
    let delta = json!({"script:first":{"body":"echo second"},"ca:one":null});
    let mut new_docs = old_docs.clone();
    for (key, value) in delta.as_object().unwrap() {
        new_docs[key] = value.clone();
    }
    let bob_docs = json!({"script:first":{"body":"echo different account"}});
    let first = batch(&alice, 0, old_docs.clone())?;
    let second = batch(&alice, 1, delta.clone())?;
    let other = batch(&bob, 0, bob_docs.clone())?;

    let (mut old_factor, mut carried, expired_ticket) = {
        let server = Server::start(previous, dir.path())?;
        let original = alice.register(&server)?;
        push(&server, &original, &first, 1)?;
        let (factor, s) = Factor::enable(&server, &alice, &original)?;
        let pending = alice.login_request(&server, "")?;
        (factor, s, pending)
    };
    println!("PASS 1/4: original registration, encrypted records, MFA and persistent session");

    let (mut changed, mut new_factor, new_user) = {
        let server = Server::start(candidate, dir.path())?;
        server.contract().context("HTTP contract")?;
        server.expect("login/finish", "", expired_ticket, 403)?;
        pull(&server, &carried, &alice, 0, 1, old_docs.clone())?;
        carried.renew(&server)?;
        old_factor
            .verify(&server, &alice, &carried)
            .context("read original TOTP")?;
        let disabled = old_factor.disable(&server, &alice, &carried)?;
        let changed = alice.rotate(&server, &disabled)?;
        let relogged = alice.login(&server, "")?;
        ensure!(
            relogged.uid == changed.uid && !relogged.mfa,
            "password re-login mismatch"
        );
        relogged.logout(&server)?;
        push(&server, &changed, &second, 2)?;
        push(&server, &changed, &first, 1)?;
        pull(&server, &changed, &alice, 1, 2, delta)?;
        let s = bob.register(&server)?;
        pull(&server, &s, &bob, 0, 0, json!({}))?;
        push(&server, &s, &other, 1)?;
        let duplicate = bob.registration(&server, "", "")?;
        server.expect("register/finish", "", duplicate.clone(), 10002)?;
        server.expect("register/finish", "", duplicate, 403)?;
        let malformed = bob.registration(&server, "", "")?;
        let mut bad = malformed.clone();
        bad["wrappedKey"] = json!(crypto::encode(&[0; 59]));
        server.expect("register/finish", "", bad, 400)?;
        server.expect("register/finish", "", malformed, 403)?;
        let grant = alice.grant(&server, "")?;
        server.expect("factor/setup", &s.token, json!({"grant":grant}), 403)?;
        server.expect("factor/setup", &changed.token, json!({"grant":grant}), 403)?;
        server.ok("logout", &s.token, json!({"refresh":changed.refresh}))?;
        pull(&server, &changed, &alice, 0, 2, new_docs.clone())?;
        let (factor, new_user) = Factor::enable(&server, &bob, &s)?;
        changes::boundaries(&server).context("sync boundary and concurrency checks")?;
        (changed, factor, new_user)
    };
    println!("PASS 2/4: candidate, all 15 endpoints, HTTP boundaries, idempotency and concurrency");

    let last = json!({"connection:host.1":null});
    {
        let server = Server::start(previous, dir.path())?;
        pull(&server, &changed, &alice, 0, 2, new_docs.clone())?;
        let history = server.ok("history", &changed.token, json!({}))?;
        ensure!(
            history[0]["revision"] == 2 && history[1]["revision"] == 1,
            "rollback history mismatch"
        );
        let snapshot = server.ok("version", &changed.token, json!({"revision":1}))?;
        changes::check(&snapshot, &alice, 1, old_docs)?;
        changed.renew(&server)?;
        alice.login(&server, "")?.logout(&server)?;
        pull(&server, &new_user, &bob, 0, 1, bob_docs.clone())?;
        new_factor
            .verify(&server, &bob, &new_user)
            .context("read candidate TOTP")?;
        push(&server, &changed, &batch(&alice, 2, last.clone())?, 3)?;
    }
    println!(
        "PASS 3/4: original server reads candidate users, sessions, TOTP, password and records"
    );

    {
        let server = Server::start(candidate, dir.path())?;
        pull(&server, &changed, &alice, 2, 3, last)?;
        new_docs["connection:host.1"] = serde_json::Value::Null;
        pull(&server, &changed, &alice, 0, 3, new_docs)?;
        pull(&server, &new_user, &bob, 0, 1, bob_docs)?;
        let disabled = new_factor.disable(&server, &bob, &new_user)?;
        disabled.logout(&server)?;
        changed.logout(&server)?;
    }
    println!("PASS 4/4: candidate reads rollback writes, recovery codes and logout");
    dir.close()?;
    Ok(())
}

// A second database is necessary to exercise key publication in the opposite direction.
fn fresh_candidate(candidate: &Path, previous: &Path) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let user = User::new("fresh")?;
    let server = Server::start(candidate, dir.path())?;
    let s = user.register(&server)?;
    let documents = json!({"script:new":true});
    push(&server, &s, &batch(&user, 0, documents.clone())?, 1)?;
    drop(server);
    let old = Server::start(previous, dir.path())?;
    let login = user.login(&old, "")?;
    ensure!(login.uid == s.uid, "new database login changed account");
    pull(&old, &login, &user, 0, 1, documents)?;
    let updated = json!({"script:new":false});
    push(&old, &login, &batch(&user, 1, updated.clone())?, 2)?;
    login.logout(&old)?;
    drop(old);
    let candidate_again = Server::start(candidate, dir.path())?;
    pull(&candidate_again, &s, &user, 0, 2, updated)?;
    drop(candidate_again);
    dir.close()?;
    println!("PASS fresh candidate database: original login, read and write, candidate read");
    Ok(())
}

fn main() -> Result<()> {
    let mut args = env::args_os().skip(1);
    let mut server = None;
    let mut previous = None;
    let mut full = false;
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("--server") => {
                server = Some(
                    PathBuf::from(args.next().context("missing server path")?).canonicalize()?,
                )
            }
            Some("--previous") => {
                previous = Some(
                    PathBuf::from(args.next().context("missing previous path")?).canonicalize()?,
                )
            }
            Some("--full") => full = true,
            _ => bail!("usage: sync-interop --server PATH [--previous PATH] [--full]"),
        }
    }
    let candidate = server.context("missing --server PATH")?;
    transitions(previous.as_deref().unwrap_or(&candidate), &candidate)?;
    if let Some(old) = previous {
        fresh_candidate(&candidate, &old)?;
    }
    if full {
        let dir = tempfile::tempdir()?;
        let server = Server::start(&candidate, dir.path())?;
        changes::large_bodies(&server)?;
        drop(server);
        dir.close()?;
        println!("PASS 64 MiB boundary and 1 MiB encrypted round trip");
    }
    Ok(())
}
