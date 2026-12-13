use super::Items;
use crate::ai_ssh::{list_connection_ids, validate_alias, AiConnectionIdRecord};
use ring::hmac;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::Path};

// This is the entire wire format. In particular there is no device permission here.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Alias {
    id: String,
    target: String,
    label: String,
    created_at: u64,
}

fn item_key(key: &hmac::Key, id: &str) -> String {
    let mac = hmac::sign(key, format!("mcp/{id}").as_bytes());
    format!("mcp:{}", hex::encode(mac.as_ref()))
}

fn parse(value: &Value) -> Result<Alias, String> {
    let alias: Alias = serde_json::from_value(value.clone()).map_err(|_| "MCP 连接记录无效")?;
    let (kind, id) = alias.target.split_once(':').ok_or("MCP 授权目标无效")?;
    if !matches!(kind, "connection" | "group") || id.is_empty() || id.contains(':') {
        return Err("MCP 授权目标无效".into());
    }
    validate_alias(&alias.id, kind == "group")?;
    Ok(alias)
}

pub(super) fn validate(key: &hmac::Key, id: &str, value: &Value) -> Result<(), String> {
    if !value.is_null() && item_key(key, &parse(value)?.id) != id {
        return Err("MCP 连接 ID 与同步记录不符".into());
    }
    Ok(())
}

pub(super) fn collect(
    dir: &Path,
    key: &hmac::Key,
    groups: &BTreeMap<String, String>,
    items: &mut Items,
) -> Result<(), String> {
    for record in list_connection_ids(dir)? {
        let target = match record.group {
            Some(group) => {
                let Some(group_id) = groups.get(&group) else {
                    continue;
                };
                format!("group:{group_id}")
            }
            None => format!("connection:{}", record.connection_id),
        };
        if items.contains_key(&target) {
            items.insert(
                item_key(key, &record.id),
                json!(Alias {
                    id: record.id,
                    target,
                    label: record.label,
                    created_at: record.created_at,
                }),
            );
        }
    }
    Ok(())
}

pub(super) fn prune(items: &mut Items, base: &Items) {
    let orphaned: Vec<_> = items
        .iter()
        .filter(|(id, value)| {
            id.starts_with("mcp:")
                && (base.get(*id).is_some_and(Value::is_null)
                    || !value["target"]
                        .as_str()
                        .is_some_and(|target| items.contains_key(target)))
        })
        .map(|(id, _)| id.clone())
        .collect();
    for id in orphaned {
        items.remove(&id);
    }
}

// A group follows its persistent ID through renames. A new alias, changed
// mapping or different login endpoint must be approved on this computer.
pub(super) fn render(dir: &Path, before: &Items, after: &Items) -> Result<Value, String> {
    let local: BTreeMap<_, _> = list_connection_ids(dir)?
        .into_iter()
        .map(|record| (record.id, record.enabled))
        .collect();
    let mut records = Vec::new();
    for (id, value) in after.iter().filter(|(id, _)| id.starts_with("mcp:")) {
        let alias = parse(value)?;
        let target = after.get(&alias.target).ok_or("找不到 MCP 授权目标")?;
        let previous = before.get(&alias.target);
        let enabled = local.get(&alias.id) == Some(&true)
            && before.get(id) == Some(value)
            && previous.is_some_and(|old| {
                ["host", "port", "username"]
                    .iter()
                    .all(|field| old[field] == target[field])
            });
        let group = if alias.target.starts_with("group:") {
            Some(target["name"].as_str().ok_or("分组名称无效")?.to_string())
        } else {
            None
        };
        records.push(AiConnectionIdRecord {
            id: alias.id,
            connection_id: alias
                .target
                .strip_prefix("connection:")
                .unwrap_or("")
                .into(),
            group,
            label: alias.label,
            enabled,
            created_at: alias.created_at,
        });
    }
    records.sort_by_key(|record| std::cmp::Reverse(record.created_at));
    Ok(json!(records))
}
