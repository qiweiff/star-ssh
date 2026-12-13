use super::{engine::checkpoint, local, Items, SyncState};
use crate::host_keys::{identity, known_hosts, validate_fingerprint, write_trusted};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::Path};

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
