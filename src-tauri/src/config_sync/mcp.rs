use super::Items;
use crate::ai_ssh::{list_connection_ids, validate_alias, AiConnectionIdRecord};
use ring::hmac;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::Path};

// The default group always exists and has no group item or persistent group ID.
// Keep it outside the named group namespace, even when a custom name is "默认分组".
const DEFAULT_GROUP_TARGET: &str = "builtin:default";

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
    let group = match alias.target.split_once(':') {
        Some(("connection", id)) if !id.is_empty() && !id.contains(':') => false,
        Some(("group", id)) if !id.is_empty() && !id.contains(':') => true,
        _ if alias.target == DEFAULT_GROUP_TARGET => true,
        _ => return Err("MCP 授权目标无效".into()),
    };
    validate_alias(&alias.id, group)?;
    Ok(alias)
}

fn target_exists(items: &Items, target: &str) -> bool {
    target == DEFAULT_GROUP_TARGET || items.contains_key(target)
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
            Some(group) if group.is_empty() => DEFAULT_GROUP_TARGET.to_owned(),
            Some(group) => {
                let Some(group_id) = groups.get(&group) else {
                    continue;
                };
                format!("group:{group_id}")
            }
            None => format!("connection:{}", record.connection_id),
        };
        if target_exists(items, &target) {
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
                        .is_some_and(|target| target_exists(items, target)))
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
        .map(|record| (record.id.clone(), record))
        .collect();
    let mut records = Vec::new();
    for (id, value) in after.iter().filter(|(id, _)| id.starts_with("mcp:")) {
        let alias = parse(value)?;
        let (group, same_target) = if alias.target == DEFAULT_GROUP_TARGET {
            (Some(String::new()), true)
        } else {
            let target = after.get(&alias.target).ok_or("找不到 MCP 授权目标")?;
            let same_target = before.get(&alias.target).is_some_and(|old| {
                ["host", "port", "username"]
                    .iter()
                    .all(|field| old[field] == target[field])
            });
            let group = if alias.target.starts_with("group:") {
                Some(
                    target["name"]
                        .as_str()
                        .filter(|name| !name.is_empty())
                        .ok_or("分组名称无效")?
                        .to_string(),
                )
            } else {
                None
            };
            (group, same_target)
        };
        let previous = local
            .get(&alias.id)
            .filter(|_| before.get(id) == Some(value) && same_target);
        let enabled = previous.is_some_and(|record| record.enabled);
        records.push(
            AiConnectionIdRecord {
                id: alias.id,
                connection_id: alias
                    .target
                    .strip_prefix("connection:")
                    .unwrap_or("")
                    .into(),
                group,
                label: alias.label,
                enabled,
                management: previous
                    .map(|r| r.management.clone())
                    .unwrap_or_else(|| Some(crate::management::Policy::synced())),
                managed_only: false,
                created_at: alias.created_at,
            }
            .on_disk(),
        );
    }
    records.sort_by_key(|record| std::cmp::Reverse(record.created_at));
    Ok(json!(records))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai_ssh::create_group_id;

    #[test]
    fn default_alias_needs_no_named_group_and_respects_revocation() {
        let dir = tempfile::tempdir().unwrap();
        let record = create_group_id(dir.path(), String::new(), String::new()).unwrap();
        let key = hmac::Key::new(hmac::HMAC_SHA256, &[5; 32]);
        let id = item_key(&key, &record.id);
        let mut items = Items::new();
        collect(dir.path(), &key, &BTreeMap::new(), &mut items).unwrap();
        prune(&mut items, &Items::new());
        assert_eq!(items.len(), 1);
        validate(&key, &id, &items[&id]).unwrap();
        assert_eq!(render(dir.path(), &items, &items).unwrap(), json!([record]));

        let mut invalid = items[&id].clone();
        invalid["target"] = json!("builtin:other");
        assert!(validate(&key, &id, &invalid).is_err());
        let mut single = items[&id].clone();
        single["id"] = json!("starssh-123456789abc");
        assert!(parse(&single).is_err());
        prune(&mut items, &Items::from([(id, Value::Null)]));
        assert!(items.is_empty());
    }
}
