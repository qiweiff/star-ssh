use super::{
    account::{Api, Session},
    crypto::{decode, decrypt, encrypt},
    local, locked,
    progress::Progress,
    read_sealed, save_sealed, Items, STATE,
};
use crate::paths::current_timestamp;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};
use uuid::Uuid;

#[derive(Clone, Serialize, Deserialize)]
struct Batch {
    id: String,
    base: u64,
    changes: Items,
}
#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Conflict {
    pub item: String,
    pub value: Value,
}
#[derive(Default, Clone, Serialize, Deserialize)]
pub(super) struct SyncState {
    pub revision: u64,
    pub last_sync: u64,
    pub base: Items,
    pub conflicts: BTreeMap<String, Conflict>,
    batch: Option<Batch>,
}

pub(super) fn checkpoint(dir: &Path) -> Result<SyncState, String> {
    Ok(read_sealed(dir, STATE)?.unwrap_or_default())
}
pub(super) fn diff(base: &Items, local: &Items) -> Items {
    base.keys()
        .chain(local.keys())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .filter_map(|key| {
            let current = local.get(key).unwrap_or(&Value::Null);
            (base.get(key).unwrap_or(&Value::Null) != current)
                .then(|| (key.clone(), current.clone()))
        })
        .collect()
}
fn put(items: &mut Items, key: &str, v: Value) {
    if v.is_null() {
        items.remove(key);
    } else {
        items.insert(key.into(), v);
    }
}
pub(super) fn conflict_detail(current: &Value, saved: &Value) -> Value {
    let fields: BTreeSet<_> = [current, saved]
        .into_iter()
        .filter_map(Value::as_object)
        .flat_map(|o| o.keys())
        .collect();
    let differences: Vec<_> = fields
        .into_iter()
        .filter(|k| current.get(*k) != saved.get(*k))
        .map(|key| {
            let display = |value: Option<&Value>| -> String {
                let Some(v) = value.filter(|v| !v.is_null()) else {
                    return "—".into();
                };
                if matches!(
                    key.as_str(),
                    "password" | "privateKey" | "privateKeyPassphrase" | "totpSecret" | "keyPem"
                ) {
                    return if v.as_str().is_some_and(|s| !s.is_empty()) {
                        "已设置（已隐藏）"
                    } else {
                        "未设置"
                    }
                    .into();
                }
                v.as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| v.to_string())
            };
            json!({"field":key,"current":display(current.get(key)),"saved":display(saved.get(key))})
        })
        .collect();
    json!({"currentDeleted":current.is_null(),"savedDeleted":saved.is_null(),"fields":differences})
}
pub(super) fn conflict_version(
    key: &str,
    current: &Value,
    conflict: &Conflict,
) -> Result<String, String> {
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, &decode(key)?);
    let bytes = serde_json::to_vec(&(current, conflict)).map_err(|e| e.to_string())?;
    Ok(hex::encode(ring::hmac::sign(&key, &bytes).as_ref()))
}

pub(super) fn resolve_conflict(
    state: &mut SyncState,
    current: &Items,
    id: &str,
    expected: &str,
    use_saved: bool,
    key: &str,
) -> Result<Items, String> {
    let conflict = state.conflicts.get(id).ok_or("冲突记录已处理")?;
    let value = current.get(&conflict.item).unwrap_or(&Value::Null);
    if conflict_version(key, value, conflict)? != expected {
        return Err("当前配置已更新，请重新查看差异后确认".into());
    }
    let mut next = current.clone();
    if use_saved {
        put(&mut next, &conflict.item, conflict.value.clone());
    }
    super::mcp::prune(&mut next, &state.base);
    prune_missing_groups(&mut next);
    state.conflicts.remove(id);
    Ok(next)
}

pub(super) fn merge(state: &mut SyncState, current: &Items, incoming: Items) -> Items {
    let mut next = current.clone();
    for (id, remote) in incoming {
        let base = state.base.insert(id.clone(), remote.clone());
        let local = current.get(&id).unwrap_or(&Value::Null);
        // IDs are immutable. Deletion wins even if another device was offline.
        if id.starts_with("mcp:")
            && (remote.is_null()
                || base
                    .as_ref()
                    .is_some_and(|old| old.is_null() || local.is_null()))
        {
            next.remove(&id);
            continue;
        }
        if local == &remote || base.as_ref() == Some(&remote) {
            continue;
        }
        let mut winner = remote.clone();
        if local != base.as_ref().unwrap_or(&Value::Null) {
            if id.starts_with("recent:") && remote.is_object() && local.is_object() {
                if local["lastConnectedAt"].as_u64() > remote["lastConnectedAt"].as_u64() {
                    winner = local.clone();
                }
            } else {
                let losing = if local.is_null() {
                    winner = Value::Null;
                    remote
                } else {
                    local.clone()
                };
                state.conflicts.insert(
                    Uuid::new_v4().to_string(),
                    Conflict {
                        item: id.clone(),
                        value: losing,
                    },
                );
            }
        }
        put(&mut next, &id, winner);
    }
    super::mcp::prune(&mut next, &state.base);
    // Connections may have been moved concurrently with a group deletion.
    let mut names = BTreeSet::new();
    for (k, v) in next.iter_mut().filter(|(k, _)| k.starts_with("group:")) {
        if let Some(n) = v["name"].as_str() {
            let mut name = n.to_owned();
            while !names.insert(name.clone()) {
                name = format!("{name} ({})", &k[6..].chars().take(8).collect::<String>())
            }
            v["name"] = json!(name);
        }
    }
    let mut order: Vec<_> = next
        .iter()
        .filter(|(id, _)| id.starts_with("group:"))
        .map(|(id, v)| (local::group_sort_key(v), id.clone()))
        .collect();
    order.sort();
    for (index, (_, id)) in order.into_iter().enumerate() {
        if let Some(v) = next.get_mut(&id).filter(|v| v.is_object()) {
            v["order"] = json!(index)
        }
    }
    prune_missing_groups(&mut next);
    next.retain(|id, _| {
        !id.strip_prefix("recent:").is_some_and(|c| {
            state
                .base
                .get(&format!("connection:{c}"))
                .is_some_and(Value::is_null)
        })
    });
    next
}

fn prune_missing_groups(items: &mut Items) {
    let ids: BTreeSet<_> = items
        .keys()
        .filter_map(|k| k.strip_prefix("group:").map(str::to_owned))
        .collect();
    for (_, doc) in items
        .iter_mut()
        .filter(|(k, _)| k.starts_with("connection:"))
    {
        // Invalid records are rejected by local::render before installation.
        if let Ok(mut groups) = crate::connection_groups::ConnectionGroups::deserialize(&*doc) {
            if groups.names().any(|id| !id.is_empty() && !ids.contains(id)) {
                groups.remap(|id| ids.get(id).cloned());
                groups.write_synced(doc);
            }
        }
    }
}

#[derive(Deserialize)]
struct Delta {
    revision: u64,
    changes: BTreeMap<String, String>,
}
fn unpack(data: Value, s: &Session) -> Result<(u64, Items), String> {
    let delta: Delta = serde_json::from_value(data).map_err(|e| e.to_string())?;
    let key = decode(&s.key)?;
    let mut items = Items::new();
    let mac = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, &key);
    for (id, body) in delta.changes {
        let plain = decrypt(&key, &id, &body)?;
        let value = serde_json::from_slice(&plain).map_err(|e| e.to_string())?;
        if id.starts_with("mcp:") {
            super::mcp::validate(&mac, &id, &value)?;
        }
        items.insert(id, value);
    }
    Ok((delta.revision, items))
}
fn pack(batch: &Batch, s: &Session) -> Result<Value, String> {
    let mut changes = BTreeMap::new();
    let key = decode(&s.key)?;
    for (id, doc) in &batch.changes {
        changes.insert(
            id,
            encrypt(
                &key,
                id,
                &serde_json::to_vec(doc).map_err(|e| e.to_string())?,
            )?,
        );
    }
    Ok(json!({"base":batch.base,"batch":batch.id,"changes":changes}))
}
pub(super) async fn run(
    root: &Path,
    dir: &Path,
    api: &Api,
    s: &mut Session,
    applied: &impl Fn(),
) -> Result<(), String> {
    let clean = locked(dir, || {
        local::recover(dir)?;
        Progress::clean(dir)
    })?;
    let mut first_pull = None;
    if let Some(p) = clean {
        let reply = api
            .authed(root, s, "pull", json!({"since":p.revision}))
            .await?;
        let (revision, changes) = unpack(reply, s)?;
        if revision == p.revision && changes.is_empty() {
            let still_clean = locked(dir, || {
                if Progress::clean(dir)?.is_none() {
                    return Ok(false);
                }
                Progress::record(dir, revision, p.has_conflicts)?;
                Ok(true)
            })?;
            if still_clean {
                return Ok(());
            }
        }
        first_pull = Some((p.revision, revision, changes));
    }
    let mut state = locked(dir, || checkpoint(dir))?;
    // Retry an unacknowledged batch before pulling. A successful retry may acknowledge
    // an older revision; the subsequent pull still visits every intervening change.
    for _ in 0..8 {
        if let Some(batch) = &state.batch {
            let data = pack(batch, s)?;
            match api.authed(root, s, "push", data).await {
                Ok(v) => {
                    let rev = v["revision"]
                        .as_u64()
                        .filter(|r| *r == batch.base + 1)
                        .ok_or("提交回执版本无效")?;
                    state.base.extend(batch.changes.clone());
                    state.revision = rev;
                }
                Err(e) if e.code == 10001 => {}
                Err(e) => return Err(e.message),
            }
            state.batch = None;
            locked(dir, || save_sealed(dir, STATE, &state))?;
        }
        let (rev, changes) = if let Some((_, rev, items)) = first_pull
            .take()
            .filter(|(base, _, _)| *base == state.revision)
        {
            (rev, items)
        } else {
            let reply = api
                .authed(root, s, "pull", json!({"since":state.revision}))
                .await?;
            unpack(reply, s)?
        };
        if rev < state.revision {
            return Err("服务器版本倒退".into());
        }
        let changed = locked(dir, || {
            let current = local::read_items(dir, &s.key)?;
            let next = merge(&mut state, &current, changes);
            state.revision = rev;
            let outgoing = diff(&state.base, &next);
            if outgoing.is_empty() {
                state.last_sync = current_timestamp()?
            } else {
                state.batch = Some(Batch {
                    id: Uuid::new_v4().to_string(),
                    base: rev,
                    changes: outgoing,
                })
            }
            let changed = local::install(dir, &current, &next, &state)?;
            if state.batch.is_none() {
                Progress::record(dir, rev, !state.conflicts.is_empty())?
            }
            Ok(changed)
        })?;
        if changed {
            applied()
        }
        if state.batch.is_none() {
            return Ok(());
        }
    }
    Err("其他设备正在持续修改配置，待同步内容已保存".into())
}

pub(super) async fn restore(
    root: &Path,
    dir: &Path,
    api: &Api,
    s: &mut Session,
    revision: u64,
    applied: &impl Fn(),
) -> Result<(), String> {
    run(root, dir, api, s, applied).await?;
    let reply = api
        .authed(root, s, "version", json!({"revision":revision}))
        .await?;
    let (_, mut desired) = unpack(reply, s)?;
    desired.retain(|k, v| !v.is_null() && !k.starts_with("mcp:"));
    locked(dir, || {
        let state = checkpoint(dir)?;
        let current = local::read_items(dir, &s.key)?;
        if !diff(&state.base, &current).is_empty() {
            return Err("恢复时本机配置发生变化，请重试".into());
        }
        // Keep current MCP grants only. History cannot resurrect a revoked ID.
        desired.extend(
            current
                .iter()
                .filter(|(k, _)| k.starts_with("ca:") || k.starts_with("mcp:"))
                .map(|(k, v)| (k.clone(), v.clone())),
        );
        super::mcp::prune(&mut desired, &state.base);
        local::install(dir, &current, &desired, &state)
    })?;
    applied();
    run(root, dir, api, s, applied).await
}
