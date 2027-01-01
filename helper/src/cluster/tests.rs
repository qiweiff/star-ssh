use super::*;
use ed25519_dalek::Signer;
use std::os::unix::fs::{PermissionsExt, symlink};

fn temporary_store() -> Result<(tempfile::TempDir, Store)> {
    let temp = tempfile::tempdir()?;
    let dir = temp.path().to_owned();
    let mut host = b"\0\0\0\x0bssh-ed25519\0\0\0\x20".to_vec();
    host.extend_from_slice(
        SigningKey::from_bytes(&rand::random())
            .verifying_key()
            .as_bytes(),
    );
    let host_file = dir.join("ed25519.pub");
    atomic_write(
        &host_file,
        format!("ssh-ed25519 {} test\n", B64.encode(host)).as_bytes(),
        0o600,
    )?;
    let st = Store {
        ssh_dir: dir.join(".ssh"),
        dir,
        host_file,
        schedule: || Ok(()),
        call: |_, _, _| bail!("offline"),
    };
    Ok((temp, st))
}
fn sign(key: &SigningKey, body: Value) -> Signed {
    let bytes = serde_json::to_vec(&body).unwrap();
    let signature = key.sign(&[b"StarSSH cluster v1\n".as_slice(), bytes.as_slice()].concat());
    Signed {
        actor: B64.encode(key.verifying_key().as_bytes()),
        body: B64.encode(bytes),
        signature: B64.encode(signature.to_bytes()),
    }
}
fn execute(store: &Store, key: &SigningKey, body: Value) -> Result<Value> {
    let signed = sign(key, json!({"request":body,"time":now()}));
    let request = signed.verify()?;
    store.execute(signed, request, "")
}
fn leader(id: &str, store: &Store, key: &SigningKey) -> Result<Value> {
    execute(
        store,
        key,
        json!({"action":"create","id":id,"name":"集群","node":{"host":"a","port":22,"name":"A"},"user":{"name":"用户"}}),
    )
}
#[test]
fn signed_actions_and_deadlines() -> Result<()> {
    let key = SigningKey::from_bytes(&[14; 32]);
    let request = |at: i64| sign(&key, json!({"time":at,"request":{"action":"list"}}));
    let mut msg = request(now());
    assert_eq!(msg.verify()?.action, "list");
    msg.body = request(now() - 1).body;
    assert!(msg.verify().is_err());
    assert!(request(now() - 301).verify().is_err());
    assert!(request(now() + 3600).verify().is_err());
    assert!(request(i64::MIN).verify().is_err());
    assert!(public(&B64.encode([0; 32])).is_err());
    assert!(bounded::<Value>(&b"{ }"[..], 2).is_err());
    assert!(bounded::<Value>(&b"{}{}"[..], 4).is_err());
    Ok(())
}
#[test]
fn users_revisions_and_integrity() -> Result<()> {
    let (_tmp, st) = temporary_store()?;
    let key = SigningKey::from_bytes(&[9; 32]);
    let reader = SigningKey::from_bytes(&[10; 32]);
    let actor = B64.encode(key.verifying_key().as_bytes());
    let other = B64.encode(reader.verifying_key().as_bytes());
    let id = new_id()?;
    let a = leader(&id, &st, &key)?;
    assert!(leader(&id, &st, &key).is_err());
    let user = json!({"name":"viewer","publicKey":other,"role":"viewer"});
    let grant = json!({"id":id,"action":"user","revision":1,"user":user});
    execute(&st, &key, grant.clone())?;
    assert!(execute(&st, &key, grant).is_err());
    assert!(execute(&st, &reader, json!({"id":id,"action":"sync","revision":2})).is_err());
    assert!(
        execute(
            &st,
            &key,
            json!({"id":id,"action":"revoke","revision":2,"user":{"publicKey":actor}})
        )
        .is_err()
    );
    let listed = st.list(&other)?;
    assert_eq!(listed["items"][0]["local"], a["id"]);
    assert!(!listed.to_string().contains("privateKey"));
    atomic_write(st.path(&new_id()?), b"{", 0o600)?;
    assert_eq!(st.list(&other)?["unreadable"], 1);
    execute(
        &st,
        &key,
        json!({"id":id,"action":"revoke","revision":2,"user":user}),
    )?;
    assert_eq!(st.list(&other)?["items"], json!([]));
    let _lock = st.lock(&id)?;
    assert!(st.lock(&id).is_err());
    assert!(st.lock("../id").is_err());
    fs::set_permissions(st.path(&id), fs::Permissions::from_mode(0o644))?;
    assert!(st.read(&id).is_err());
    let uid = new_id()?;
    symlink(st.path(&id), st.path(&uid))?;
    assert!(st.read(&uid).is_err());
    Ok(())
}
#[test]
fn dns_scope_does_not_expand_wildcards() -> Result<()> {
    let (_tmp, store) = temporary_store()?;
    let id = new_id()?;
    leader(&id, &store, &SigningKey::from_bytes(&[22; 32]))?;
    let mut s = store.read(&id)?;
    s.dns_profile = new_id()?;
    s.view.config.issue_domains = vec!["*.example.test".into(), "edge.example.test".into()];
    assert!(!json!(s.view).to_string().contains(&s.dns_profile));
    let mut req = Request {
        domains: vec!["EDGE.example.test.".into(), "*.example.test".into()],
        dns_account: "approved".into(),
        ..Default::default()
    };
    s.authorize_issuance(&mut req)?;
    assert_eq!(req.dns_account, s.dns_profile);
    assert!(s.authorize_issuance(&mut req).is_err());
    req.dns_account = "approved".into();
    req.domains.push("extra.example.test".into());
    assert!(s.authorize_issuance(&mut req).is_err());
    Ok(())
}
#[test]
fn pair_retry_offline_and_authorization_isolation() -> Result<()> {
    let (_ad, mut a) = temporary_store()?;
    let (_bd, b) = temporary_store()?;
    let key = SigningKey::from_bytes(&[7; 32]);
    let id = new_id()?;
    let primary = leader(&id, &a, &key)?;
    let p = primary["id"].as_str().unwrap();
    let keys = b.ssh_dir.join("authorized_keys");
    private_program_directory(&b.ssh_dir, true)?;
    atomic_write(&keys, b"unrelated key", 0o600)?;
    let prep = json!({"id":id,"action":"prepare","name":"demo","node":{"name":"B","port":22,"host":"b"},"leader":primary,"user":{"name":"管理员"}});
    let member = execute(&b, &key, prep.clone())?;
    let m = member["id"].as_str().unwrap();
    assert_eq!(execute(&b, &key, prep.clone())?, member);
    assert!(execute(&b, &SigningKey::from_bytes(&[17; 32]), prep).is_err());
    assert_eq!(
        fs::read_to_string(&keys)?
            .matches("restrict,command=")
            .count(),
        1
    );
    let add = json!({"action":"add","id":id,"node":member,"revision":1});
    assert!(execute(&a, &key, add.clone()).is_err());
    assert_eq!(fs::read_to_string(a.ssh_dir.join("authorized_keys"))?, "");
    a.call = |_, _, packet| match packet {
        Packet::Probe => Ok(Reply::default()),
        _ => bail!("offline"),
    };
    execute(&a, &key, add)?;
    let mut state = a.read(&id)?;
    assert_eq!(state.view.receipts[m].error, "offline");
    let bundle = state.bundle(m)?;
    assert!(!json!(bundle).to_string().contains("privateKey"));
    assert!(state.bundle("removed").is_err());
    let result = b.handle(&id, p, Packet::Apply { bundle })?;
    assert!(result.error.is_empty());
    state.record_receipt(m, result.receipt.unwrap())?;
    assert!(state.record_receipt(m, Receipt::default()).is_err());
    assert!(
        a.handle(&id, "removed", Packet::Fetch { request: None })
            .is_err()
    );
    let mut fork = state.bundle(m)?;
    fork.config.name = "other".into();
    assert!(
        !b.handle(&id, p, Packet::Apply { bundle: fork })?
            .error
            .is_empty()
    );
    let mut stale = state.bundle(m)?;
    stale.config.revision = 1;
    assert!(
        !b.handle(&id, p, Packet::Apply { bundle: stale })?
            .error
            .is_empty()
    );
    b.reconcile(&id)?;
    let err = execute(
        &a,
        &key,
        json!({"action":"remove","id":id,"target":m,"revision":2}),
    )
    .unwrap_err();
    assert!(err.to_string().contains("离线节点"));
    assert!(a.read(&id)?.view.config.node(m).is_none());
    execute(
        &b,
        &key,
        json!({"action":"disconnect","id":id,"revision":2}),
    )?;
    assert_eq!(fs::read_to_string(keys)?, "unrelated key\n");
    Ok(())
}
