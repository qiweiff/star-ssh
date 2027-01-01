use crate::protocol::{now, Error::Client, Request, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, OptionalExtension, Transaction};
use serde_json::{json, Map, Value};

fn valid_item(key: &str) -> bool {
    match key.split_once(':') {
        Some(("mcp", v)) => {
            v.len() == 64
                && v.bytes()
                    .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        }
        Some(("connection" | "group" | "script" | "recent" | "ca", v)) => {
            (1..=256).contains(&v.len())
                && v.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
        }
        _ => false,
    }
}
fn head(tx: &Transaction, user: &str) -> Result<i64> {
    Ok(
        tx.query_row("SELECT revision FROM users WHERE id=?", [user], |r| {
            r.get(0)
        })?,
    )
}
fn read(tx: &Transaction, user: &str, since: i64, until: i64) -> Result {
    let mut items = Map::new();
    if since < until {
        // The only aggregate is MAX(rev). SQLite takes body from that row.
        let mut stmt=tx.prepare_cached("SELECT item,body,MAX(rev) FROM versions WHERE user=? AND rev>? AND rev<=? GROUP BY item")?;
        let mut rows = stmt.query(params![user, since, until])?;
        while let Some(row) = rows.next()? {
            let body: &[u8] = row.get_ref(1)?.as_blob().map_err(rusqlite::Error::from)?;
            items.insert(row.get(0)?, Value::String(STANDARD.encode(body)));
        }
    }
    let mut reply = json!({"revision":until});
    reply["changes"] = Value::Object(items);
    Ok(reply)
}
pub fn pull(tx: &Transaction, user: &str, r: &Request) -> Result {
    let rev = head(tx, user)?;
    let since = r
        .since
        .filter(|v| (0..=rev).contains(v))
        .ok_or(Client(400, "同步游标无效，请检查服务器数据"))?;
    read(tx, user, since, rev)
}
pub fn version(tx: &Transaction, user: &str, r: &Request) -> Result {
    let rev = head(tx, user)?;
    let until = r
        .revision
        .filter(|v| *v >= 1 && *v <= rev && *v > rev - 5)
        .ok_or(Client(400, "该版本已过期"))?;
    read(tx, user, 0, until)
}
pub fn history(tx: &Transaction, user: &str) -> Result {
    let mut stmt =
        tx.prepare_cached("SELECT rev,stamp FROM commits WHERE user=? ORDER BY rev DESC LIMIT 5")?;
    let rows = stmt.query_map([user], |row| {
        Ok(json!({"revision":row.get::<_,i64>(0)?,"stamp":row.get::<_,i64>(1)?}))
    })?;
    Ok(Value::Array(rows.collect::<rusqlite::Result<_>>()?))
}
pub fn push(tx: &Transaction, user: &str, r: &Request) -> Result {
    let batch = &r.batch;
    let base = r
        .base
        .filter(|v| *v >= 0)
        .ok_or(Client(400, "提交格式无效"))?;
    if !(32..=36).contains(&batch.len())
        || !batch.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-')
        || r.changes.is_empty()
    {
        return Err(Client(400, "提交格式无效"));
    }
    // Idempotency survives history pruning and client restarts.
    if let Some(rev) = tx
        .query_row(
            "SELECT rev FROM commits WHERE user=? AND batch=?",
            params![user, batch],
            |row| row.get::<_, i64>(0),
        )
        .optional()?
    {
        return Ok(json!({"revision":rev}));
    }
    if r.changes
        .iter()
        .any(|(id, b)| !valid_item(id) || b.0.len() < 29)
    {
        return Err(Client(400, "配置条目无效"));
    }
    let conflict = Client(10001, "远端版本已更新");
    let Some(rev) = base.checked_add(1) else {
        return Err(conflict);
    };
    if tx.execute(
        "UPDATE users SET revision=? WHERE id=? AND revision=?",
        params![rev, user, base],
    )? != 1
    {
        return Err(conflict);
    }
    tx.execute(
        "INSERT INTO commits VALUES(?,?,?,?)",
        params![user, batch, rev, now()],
    )?;
    let mut insert = tx.prepare_cached("INSERT INTO versions VALUES(?,?,?,?)")?;
    // Retain the last value at the oldest restorable snapshot, even for
    // rarely modified items and encrypted deletion markers.
    let mut prune = tx.prepare_cached(
        "DELETE FROM versions WHERE user=?1 AND item=?2 AND rev<(
        SELECT MAX(rev) FROM versions WHERE user=?1 AND item=?2 AND rev<=?3)",
    )?;
    for (key, body) in &r.changes {
        insert.execute(params![user, key, rev, body.0])?;
        prune.execute(params![user, key, rev - 4])?;
    }
    Ok(json!({"revision":rev}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn opaque_mcp_ids_and_item_names() {
        assert!(valid_item(&format!("mcp:{}", "d".repeat(64))));
        for id in [
            "mcp:starssh-123456789abc",
            "mcp:invalid",
            "group:",
            "script:x:y",
            "ca:☁",
        ] {
            assert!(!valid_item(id));
        }
        assert!(!valid_item(&format!("mcp:{}", "A".repeat(64))));
        assert!(valid_item(&format!("connection:{}", "-".repeat(256))));
        assert!(!valid_item(&format!("connection:{}", "-".repeat(257))));
    }
}
