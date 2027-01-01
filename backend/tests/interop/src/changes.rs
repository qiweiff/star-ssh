use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};
use std::{sync::Barrier, thread};
use sync_interop::{
    crypto::{decrypt, encode, encrypt},
    field, Server, Session, User,
};

pub fn batch(u: &User, base: u64, changes: Value) -> Result<Value> {
    let mut sealed = json!({});
    for (key, doc) in changes.as_object().context("changes not object")? {
        sealed[key] =
            json!(encrypt(&u.key, key, &serde_json::to_vec(doc)?).map_err(anyhow::Error::msg)?);
    }
    Ok(json!({"base":base,"batch":format!("{base:032x}"),"changes":sealed}))
}

pub fn push(server: &Server, s: &Session, request: &Value, rev: u64) -> Result<()> {
    let result = server.ok("push", &s.token, request.clone())?;
    ensure!(result["revision"] == rev, "push: expected revision {rev}");
    Ok(())
}

pub fn pull(
    server: &Server,
    s: &Session,
    u: &User,
    since: u64,
    rev: u64,
    expected: Value,
) -> Result<()> {
    let data = server.ok("pull", &s.token, json!({"since":since}))?;
    check(&data, u, rev, expected)
}

pub fn check(data: &Value, u: &User, rev: u64, expected: Value) -> Result<()> {
    ensure!(data["revision"] == rev, "read: expected revision {rev}");
    let changes = data["changes"].as_object().context("changes omitted")?;
    let mut actual = json!({});
    for key in changes.keys() {
        let plain =
            decrypt(&u.key, key, field(&data["changes"], key)?).map_err(anyhow::Error::msg)?;
        actual[key] = serde_json::from_slice(&plain)?;
    }
    ensure!(
        actual == expected,
        "decrypted changes differ at revision {rev}"
    );
    Ok(())
}

fn race(server: &Server, s: &Session, req: &Value, distinct: bool) -> Result<()> {
    const COUNT: usize = 4;
    let gate = Barrier::new(COUNT);
    thread::scope(|scope| -> Result<()> {
        let mut jobs = vec![];
        for index in 0..COUNT {
            let mut body = req.clone();
            if distinct {
                body["batch"] = json!(format!("{:032x}", index + 100));
            }
            let body = serde_json::to_vec(&body)?;
            let barrier = &gate;
            jobs.push(scope.spawn(move || {
                barrier.wait();
                server.raw("push", &s.token, body)
            }));
        }
        let mut winners = 0;
        for job in jobs {
            let (status, reply) = job
                .join()
                .map_err(|_| anyhow::anyhow!("worker panicked"))??;
            if status == 200 {
                let expected = req["base"].as_u64().unwrap() + 1;
                ensure!(
                    reply["data"]["revision"] == expected,
                    "wrong winning revision"
                );
                winners += 1;
            } else {
                ensure!(
                    status == 10001,
                    "unexpected concurrent push status {status}"
                );
            }
        }
        ensure!(
            winners == if distinct { 1 } else { COUNT },
            "wrong winner count {winners}"
        );
        Ok(())
    })
}

pub fn boundaries(server: &Server) -> Result<()> {
    let u = User::new("boundaries")?;
    let s = u.register(server)?;
    ensure!(
        server.ok("history", &s.token, json!({}))? == json!([]),
        "new account not empty"
    );
    for value in [
        json!({}),
        json!({"since":-1}),
        json!({"since":1}),
        json!({"since":null}),
    ] {
        server.expect("pull", &s.token, value, 400)?;
    }
    let first = batch(
        &u,
        0,
        json!({"script:x":{"name":"first"},"group:unchanged":1}),
    )?;
    for key in [
        "invalid:foo",
        "script:",
        "connection:/",
        "mcp:public",
        &format!("mcp:{}", "A".repeat(64)),
        &format!("ca:{}", "b".repeat(257)),
    ] {
        let mut invalid = first.clone();
        invalid["changes"][key] = json!(encode(&[1; 29]));
        server.expect("push", &s.token, invalid, 400)?;
    }
    for (key, bad) in [
        ("base", json!(-1)),
        ("base", Value::Null),
        ("batch", json!("short")),
        ("batch", json!("x".repeat(32))),
        ("changes", json!({})),
        ("changes", json!({"group:q":encode(&[0;28])})),
    ] {
        let mut invalid = first.clone();
        invalid[key] = bad;
        server.expect("push", &s.token, invalid, 400)?;
    }
    pull(server, &s, &u, 0, 0, json!({}))?;

    race(server, &s, &first, false)?;
    let second = batch(&u, 1, json!({"recent:abc":2}))?;
    race(server, &s, &second, true)?;
    for rev in 3..=8 {
        let changes = match rev {
            3 | 4 => json!({"recent:abc":rev}),
            5 => json!({"script:x":null}),
            _ => json!({"script:x":rev}),
        };
        let request = batch(&u, rev - 1, changes)?;
        push(server, &s, &request, rev)?;
    }
    // Same ID remains idempotent even when the original revision is no longer restorable.
    push(server, &s, &first, 1)?;
    let history = server.ok("history", &s.token, json!({}))?;
    let records = history.as_array().context("history is not an array")?;
    ensure!(
        records.len() == 5
            && records
                .iter()
                .enumerate()
                .all(|(i, r)| r["revision"] == 8 - i && r["stamp"].as_u64().is_some_and(|s| s > 0)),
        "history retention or order mismatch"
    );
    for rev in [-1, 0, 3, 9] {
        server.expect("version", &s.token, json!({"revision":rev}), 400)?;
    }
    for (rev, x) in [
        (4, json!({"name":"first"})),
        (5, Value::Null),
        (8, json!(8)),
    ] {
        let data = server.ok("version", &s.token, json!({"revision":rev}))?;
        check(
            &data,
            &u,
            rev,
            json!({"script:x":x,"group:unchanged":1,"recent:abc":4}),
        )?;
    }
    pull(
        server,
        &s,
        &u,
        0,
        8,
        json!({"script:x":8,"group:unchanged":1,"recent:abc":4}),
    )?;
    pull(server, &s, &u, 4, 8, json!({"script:x":8}))?;
    pull(server, &s, &u, 8, 8, json!({}))?;
    let mut min = first;
    min["base"] = json!(8);
    min["batch"] = json!("01234567-89ab-cdef-0123-456789abcdef");
    min["changes"] = json!({format!("connection:{}","a".repeat(256)):encode(&[0;29])});
    push(server, &s, &min, 9)?;
    s.logout(server)
}

pub fn large_bodies(server: &Server) -> Result<()> {
    let u = User::new("large-bodies")?;
    let s = u.register(server)?;
    let mut body = vec![b' '; (64 << 20) - 2];
    body.extend_from_slice(b"{}");
    ensure!(
        server.raw("push", "", body.clone())?.0 == 401,
        "64 MiB request rejected before authentication"
    );
    body.insert(0, b' ');
    ensure!(
        server.raw("push", "", body)?.0 == 400,
        "oversized push was not rejected"
    );
    let plain = json!({"script:large":"d".repeat(1024*1024)});
    push(server, &s, &batch(&u, 0, plain.clone())?, 1)?;
    pull(server, &s, &u, 0, 1, plain)?;
    s.logout(server)
}
