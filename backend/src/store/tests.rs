use super::{Operation::*, *};
use crate::protocol::{hash, now, Blob, Error::Client};
use rusqlite::params;
use std::net::Ipv4Addr;

const IP: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);
const MASTER: [u8; 32] = [42; 32];

fn fixture(path: &Path) -> Store {
    let store = Store::open(path, &MASTER).unwrap();
    store.db.execute("INSERT INTO users(id,name,credential,record,wrapped) VALUES('alice','alice',x'00',x'00',x'00')",[]).unwrap();
    store
        .db
        .execute(
            "INSERT INTO sessions VALUES(?,?,'alice',?,?)",
            params![hash("access"), hash("refresh"), now() + 900, now() + 3600],
        )
        .unwrap();
    store
}

fn push(base: i64) -> Request {
    Request {
        base: Some(base),
        batch: format!("{base:032x}"),
        changes: [("connection:test".to_owned(), Blob(vec![1; 29]))].into(),
        ..Default::default()
    }
}

#[test]
fn existing_database_never_rekeys_on_invalid_master_or_unreadable_setup() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("sync.sqlite");
    let row = |db: &Connection| {
        db.query_row("SELECT value FROM settings WHERE key='opaque'", [], |r| {
            r.get::<_, Vec<u8>>(0)
        })
        .unwrap()
    };
    let setup = row(&fixture(&path).db);
    assert!(Store::open(&path, &[1; 32]).is_err());
    assert_eq!(row(&Store::open(&path, &MASTER).unwrap().db), setup);
    let db = Connection::open(&path).unwrap();
    db.execute("UPDATE settings SET value=x'00' WHERE key='opaque'", [])
        .unwrap();
    assert!(Store::open(&path, &MASTER).is_err());
    assert_eq!(row(&db), [0]);
    db.execute("DELETE FROM settings WHERE key='opaque'", [])
        .unwrap();
    assert!(Store::open(&path, &MASTER).is_err());
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM settings", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[test]
fn failed_batch_rolls_back_every_write_then_can_be_retried() {
    let mut store = fixture(Path::new(":memory:"));
    store.db.execute_batch("CREATE TRIGGER stop_write AFTER INSERT ON versions BEGIN SELECT RAISE(ABORT,'test failure'); END;").unwrap();
    assert!(matches!(
        store.handle(Push, IP, Some("access"), push(0), || false),
        Err(Error::Internal(_))
    ));
    let counts=store.db.query_row("SELECT revision,(SELECT count(*) FROM commits),(SELECT count(*) FROM versions) FROM users",[],
        |r| Ok([r.get::<_,i64>(0)?,r.get(1)?,r.get(2)?])).unwrap();
    assert_eq!(counts, [0, 0, 0]);
    store.db.execute_batch("DROP TRIGGER stop_write").unwrap();
    assert!(store
        .handle(Push, IP, Some("access"), push(0), || true)
        .is_err());
    assert_eq!(
        store
            .handle(History, IP, Some("access"), Request::default(), || false)
            .unwrap(),
        serde_json::json!([])
    );
    assert_eq!(
        store
            .handle(Push, IP, Some("access"), push(0), || false)
            .unwrap()["revision"],
        1
    );
    assert!(matches!(
        store.handle(Push, IP, Some("access"), push(i64::MAX), || false),
        Err(Client(10001, _))
    ));
}

#[test]
fn expired_sessions_and_refresh_boundaries() {
    let mut store = fixture(Path::new(":memory:"));
    store
        .db
        .execute("UPDATE sessions SET access_until=?", [now()])
        .unwrap();
    assert!(matches!(
        store.handle(History, IP, Some("access"), Request::default(), || false),
        Err(Client(401, _))
    ));
    let r = || Request {
        refresh: "refresh".into(),
        ..Default::default()
    };
    let data = store.handle(Refresh, IP, None, r(), || false).unwrap();
    assert_eq!(
        store
            .handle(
                History,
                IP,
                data["token"].as_str(),
                Request::default(),
                || false
            )
            .unwrap(),
        serde_json::json!([])
    );
    store
        .db
        .execute("UPDATE sessions SET refresh_until=?", [now()])
        .unwrap();
    assert!(matches!(
        store.handle(Refresh, IP, None, r(), || false),
        Err(Client(401, _))
    ));
}

#[test]
fn auth_rate_windows_are_separate_and_do_not_block_sync() {
    let mut store = fixture(Path::new(":memory:"));
    for _ in 0..120 {
        assert!(matches!(
            store.handle(RegisterStart, IP, None, Request::default(), || false),
            Err(Client(400, _))
        ));
    }
    assert!(matches!(
        store.handle(RegisterStart, IP, None, Request::default(), || false),
        Err(Client(429, _))
    ));
    assert!(matches!(
        store.handle(
            RegisterStart,
            "::1".parse().unwrap(),
            None,
            Request::default(),
            || false
        ),
        Err(Client(400, _))
    ));
    assert!(store
        .handle(History, IP, Some("access"), Request::default(), || false)
        .is_ok());
}

#[test]
fn seeded_factor_reopens_with_original_user_and_setup() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("sync.sqlite");
    let db = fixture(&path).db;
    let sealed = Keys::load(&db, &MASTER)
        .unwrap()
        .seal_factor("alice", b"seed")
        .unwrap();
    drop(db);
    let db = Store::open(&path, &MASTER).unwrap().db;
    let keys = Keys::load(&db, &MASTER).unwrap();
    assert_eq!(
        keys.open_factor("alice", &sealed).unwrap().as_slice(),
        b"seed"
    );
    assert!(keys.open_factor("bob", &sealed).is_err());
}
