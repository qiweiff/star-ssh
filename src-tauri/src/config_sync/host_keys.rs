use super::{engine::checkpoint, local, Items, SyncState};
use crate::host_keys::{identity, known_hosts, validate_fingerprint, write_trusted};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

// Called under the profile write lock. A sync match needs a saved record that
// is still present. First use requires no record for the endpoint under any name.
pub(crate) fn can_confirm_host_key(
    dir: &Path,
    host: &str,
    port: u16,
    synced_pin: Option<&str>,
    allow_first_use: bool,
) -> Result<bool, String> {
    let state = checkpoint(dir)?;
    let endpoint = identity(host, port);
    let matches_endpoint = |doc: &Value| {
        doc["port"].as_u64() == Some(u64::from(port))
            && doc["host"]
                .as_str()
                .is_some_and(|h| identity(h, port) == endpoint)
    };
    if state
        .conflicts
        .values()
        .any(|c| c.item.starts_with("connection:") && matches_endpoint(&c.value))
    {
        return Ok(false);
    }

    let mut synced_ids = BTreeSet::new();
    for (item, doc) in &state.base {
        let Some(id) = item.strip_prefix("connection:") else {
            continue;
        };
        if !matches_endpoint(doc) {
            continue;
        }
        if doc["id"] != id || doc["hostKeyUnverified"] == true || has_conflict(&state, item) {
            return Ok(false);
        }
        if !doc["hostKeyFingerprint"].is_null() {
            if synced_pin.is_none() || doc["hostKeyFingerprint"].as_str() != synced_pin {
                return Ok(false);
            }
            synced_ids.insert(id);
        }
    }
    if synced_ids.is_empty() && !allow_first_use {
        return Ok(false);
    }

    // Local imports, edits and deletions may not be in the checkpoint yet.
    let mut first_use = allow_first_use && synced_ids.is_empty();
    let mut matched = false;
    for path in crate::saved_connections::connection_paths(dir)? {
        let (saved, _) = crate::saved_connections::read_connection_document(&path)?;
        if identity(&saved.host, saved.port) != endpoint {
            continue;
        }
        if saved.host_key_unverified
            || path.file_stem().and_then(|s| s.to_str()) != Some(&saved.id)
            || has_conflict(&state, &format!("connection:{}", saved.id))
        {
            return Ok(false);
        }
        if let Some(pin) = saved.host_key_fingerprint.as_deref() {
            if Some(pin) != synced_pin {
                return Ok(false);
            }
            first_use = false;
            matched |= synced_ids.contains(saved.id.as_str());
        }
    }
    Ok(matched || first_use)
}

// Both reads and confirmations run under the profile write lock. A signed-out
// device can inspect saved endpoints, but cannot pre-approve their keys.
pub(super) fn review(dir: &Path, key: Option<&str>) -> Result<Vec<Value>, String> {
    local::recover(dir)?;
    let state = if key.is_some() {
        checkpoint(dir)?
    } else {
        SyncState::default()
    };
    let group_key = key.map(local::group_key).transpose()?;
    let (current, _) = local::connection_items(dir, group_key.as_ref(), false)?;
    let known = known_hosts(dir)?;
    let mut rows = Vec::new();
    // An alias may have been deleted or moved locally while a different
    // fingerprint for its old endpoint survives in the checkpoint or a conflict.
    let base = by_endpoint(&state.base);
    let disputed: BTreeSet<_> = state
        .conflicts
        .values()
        .filter(|c| c.item.starts_with("connection:"))
        .filter_map(|c| endpoint(&c.value))
        .collect();
    for (host, records) in by_endpoint(&current) {
        let local = known.get(&host);
        let mut pins = records
            .iter()
            .filter_map(|(_, doc)| doc["hostKeyFingerprint"].as_str());
        let first = pins.next();
        let conflict = disputed.contains(&host)
            || pins.any(|pin| Some(pin) != first)
            || local.is_some_and(|pin| first.is_some_and(|saved| saved != pin))
            || records.iter().any(|(id, _)| has_conflict(&state, id))
            || base.get(&host).is_some_and(|entries| {
                entries.iter().any(|(id, doc)| {
                    has_conflict(&state, id)
                        || doc["hostKeyFingerprint"]
                            .as_str()
                            .is_some_and(|pin| Some(pin) != first)
                })
            });
        let unverified_alias = records
            .iter()
            .chain(base.get(&host).into_iter().flatten())
            .any(|(_, doc)| doc["hostKeyUnverified"] == true);
        for (id, record) in &records {
            let pin = record["hostKeyFingerprint"].as_str();
            let synced = state.base.get(*id).is_some_and(|base| {
                base["host"] == record["host"]
                    && base["port"] == record["port"]
                    && base["hostKeyFingerprint"].as_str() == pin
                    && pin.is_some()
                    && base["hostKeyUnverified"] != true
            });
            let eligible = synced
                && local.is_none()
                && !conflict
                && !unverified_alias
                && state.base.get(*id) == Some(*record);
            rows.push(json!({
                "id": record["id"], "name": record["name"], "endpoint": host, "fingerprint": pin,
                "local": local, "eligible": eligible, "conflict": conflict,
                "unverified": record["hostKeyUnverified"] == true, "synced": synced,
                "unverifiedAlias": unverified_alias && local.is_none()
            }));
        }
    }
    Ok(rows)
}

// Recompute eligibility and compare only the rows the user actually saw.
// Never extend the selection to other pending servers, even in a batch.
pub(super) fn trust(dir: &Path, key: &str, selected: &Value) -> Result<(), String> {
    let changed = "待确认的指纹已变化，请重新核对";
    let selected = selected
        .as_array()
        .filter(|rows| !rows.is_empty())
        .ok_or(changed)?;
    let report = review(dir, Some(key))?;
    let eligible: BTreeMap<_, _> = report
        .iter()
        .filter(|row| row["eligible"] == true)
        .filter_map(|row| Some((row["id"].as_str()?, row)))
        .collect();
    let mut known = known_hosts(dir)?;
    for expected in selected {
        let row = *eligible
            .get(expected["id"].as_str().ok_or(changed)?)
            .ok_or(changed)?;
        if row != expected {
            return Err(changed.into());
        }
        let host = row["endpoint"].as_str().ok_or(changed)?;
        let pin = row["fingerprint"].as_str().ok_or(changed)?;
        validate_fingerprint(pin)?;
        if known.insert(host.to_owned(), pin.to_owned()).is_some() {
            return Err(changed.into());
        }
    }
    write_trusted(dir, &known)
}

fn has_conflict(state: &SyncState, id: &str) -> bool {
    state.conflicts.values().any(|conflict| conflict.item == id)
}

fn endpoint(doc: &Value) -> Option<String> {
    Some(identity(
        doc["host"].as_str()?,
        u16::try_from(doc["port"].as_u64()?).ok()?,
    ))
}

fn by_endpoint(items: &Items) -> BTreeMap<String, Vec<(&str, &Value)>> {
    let mut grouped = BTreeMap::<String, Vec<(&str, &Value)>>::new();
    for (key, doc) in items.iter().filter(|(id, _)| id.starts_with("connection:")) {
        if let Some(host) = endpoint(doc) {
            grouped.entry(host).or_default().push((key, doc));
        }
    }
    grouped
}
