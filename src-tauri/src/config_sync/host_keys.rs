use super::{engine::checkpoint, local, Items, SyncState};
use crate::host_keys::{identity, known_hosts, validate_fingerprint, write_trusted};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::Path};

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

    let mut synced_ids = std::collections::BTreeSet::new();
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

// Called under the profile write lock. Only reviewed keys from a completed
// sync may be added in bulk. Never replace a device's existing trust decision.
pub(super) fn review(dir: &Path, key: &str, approve: Option<&Value>) -> Result<Value, String> {
    local::recover(dir)?;
    let state = checkpoint(dir)?;
    let current = local::read_items(dir, key)?;
    let mut known = known_hosts(dir)?;
    let mut candidates = BTreeMap::new();
    let mut rows = Vec::new();
    let grouped = by_endpoint(&current);
    for (host, records) in grouped {
        let local = known.get(&host);
        for (id, record) in &records {
            let Some(pin) = record["hostKeyFingerprint"].as_str() else {
                continue;
            };
            if local.is_some_and(|v| v == pin) && record["hostKeyUnverified"] != true {
                continue;
            }
            validate_fingerprint(pin)?;
            let conflict = local.is_some()
                || records.iter().any(|(other, doc)| {
                    doc["hostKeyFingerprint"]
                        .as_str()
                        .is_some_and(|value| value != pin)
                        || has_conflict(&state, other)
                });
            let eligible = !conflict
                && record["hostKeyUnverified"] != true
                && state.base.get(*id) == Some(*record);
            if eligible {
                candidates.insert(host.clone(), pin.to_owned());
            }
            rows.push(json!({
                "id": id, "name": record["name"], "endpoint": host, "fingerprint": pin,
                "local": local, "eligible": eligible, "conflict": conflict,
                "unverified": record["hostKeyUnverified"] == true
            }));
        }
    }
    let report = json!({"rows": rows, "count": candidates.len()});
    if let Some(expected) = approve {
        if expected != &report || candidates.is_empty() {
            return Err("待确认的指纹已变化，请重新核对".into());
        }
        known.extend(candidates);
        write_trusted(dir, &known)?;
    }
    Ok(report)
}

fn has_conflict(state: &SyncState, id: &str) -> bool {
    state.conflicts.values().any(|conflict| conflict.item == id)
}

fn by_endpoint(items: &Items) -> BTreeMap<String, Vec<(&str, &Value)>> {
    let mut grouped = BTreeMap::<String, Vec<(&str, &Value)>>::new();
    for (key, doc) in items.iter().filter(|(id, _)| id.starts_with("connection:")) {
        if let (Some(host), Some(port)) = (doc["host"].as_str(), doc["port"].as_u64()) {
            grouped
                .entry(identity(host, port as u16))
                .or_default()
                .push((key, doc));
        }
    }
    grouped
}
