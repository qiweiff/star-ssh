use super::{crypto::decode, read_sealed, save_sealed, Items, SyncState};
use crate::{
    ai_ssh::CONNECTION_IDS_FILE,
    connection_file,
    local_ipc::write_private_file,
    models::{RecentConnectionMeta, SavedConnection, ScriptLibraryItem},
    site_certs::ca::{
        load_ca_library, validated_ca_id, write_ca_library_contents, CaMaterial, CA_LIBRARY_PATH,
    },
};
use ring::hmac;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
};

pub(crate) const GROUP_IDS: &str = "_sync_group_ids.json";
const GROUPS: &str = "_groups.json";
const SCRIPTS: &str = "_scripts.json";
const RECENT: &str = "_recent_connections.json";
const JOURNAL: &str = "_sync_v2_apply";

pub(crate) fn has_pending_install(dir: &Path) -> Result<bool, String> {
    dir.join(JOURNAL).try_exists().map_err(|e| e.to_string())
}

pub(crate) fn read_optional<T: serde::de::DeserializeOwned + Default>(
    path: &Path,
) -> Result<T, String> {
    match fs::read(path) {
        Ok(b) => {
            serde_json::from_slice(&b).map_err(|e| format!("读取 {} 失败：{e}", path.display()))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        Err(e) => Err(e.to_string()),
    }
}
// The connection list needs the same projection as sync, without reading
// scripts, MCP grants or CA material, or persisting any new group IDs.
pub(super) fn connection_items(
    dir: &Path,
    group_key: Option<&hmac::Key>,
    persist_ids: bool,
) -> Result<(Items, BTreeMap<String, String>), String> {
    let mut items = Items::new();
    let groups = crate::saved_connections::read_custom_groups(&dir.join(GROUPS))?;
    let mut names: BTreeSet<_> = groups.iter().filter(|n| !n.is_empty()).cloned().collect();
    let mut connections = Vec::new();
    let known = crate::host_keys::known_hosts(dir)?;
    for path in crate::saved_connections::connection_paths(dir)? {
        let (c, mut doc) = crate::saved_connections::read_connection_document(&path)?;
        validate_id(&c.id)?;
        if path.file_stem().and_then(|p| p.to_str()) != Some(&c.id) {
            return Err("连接文件名与 ID 不一致".into());
        }
        names.extend(
            c.groups
                .names()
                .filter(|n| !n.is_empty())
                .map(str::to_owned),
        );
        // Only project keys for saved endpoints in this account, never the whole trust store.
        if c.host_key_fingerprint.is_none() {
            if let Some(pin) = known.get(&crate::host_keys::identity(&c.host, c.port)) {
                crate::host_keys::validate_fingerprint(pin)?;
                doc["hostKeyFingerprint"] = json!(pin);
            }
        }
        connections.push((c, doc));
    }
    let Some(group_key) = group_key else {
        for (c, doc) in connections {
            items.insert(format!("connection:{}", c.id), doc);
        }
        return Ok((items, BTreeMap::new()));
    };
    let previous: BTreeMap<String, String> = read_optional(&dir.join(GROUP_IDS))?;
    let reserved: BTreeSet<_> = previous.values().collect();
    let mut ids = BTreeMap::new();
    let mut ordered = Vec::new();
    let mut ungrouped_index = 0;
    for g in groups {
        if g.is_empty() {
            ungrouped_index = ordered.len();
        } else if names.remove(&g) {
            ordered.push(g)
        }
    }
    ordered.extend(names);
    for (order, name) in ordered.into_iter().enumerate() {
        let id = previous.get(&name).cloned().unwrap_or_else(|| {
            let derived =
                hex::encode(hmac::sign(group_key, format!("group/{name}").as_bytes()).as_ref());
            // Reusing a renamed group's old name must not inherit its ID or MCP grants.
            if reserved.contains(&derived) {
                uuid::Uuid::new_v4().simple().to_string()
            } else {
                derived
            }
        });
        let mut group = json!({"name":name,"order":order});
        // The built-in section has no group ID. Named groups carry its position.
        if order < ungrouped_index {
            group["beforeUngrouped"] = json!(true);
        }
        if items.insert(format!("group:{id}"), group).is_some() {
            return Err("分组 ID 重复，请检查分组配置".into());
        }
        ids.insert(name, id);
    }
    if persist_ids && ids != previous {
        write_private_file(
            &dir.join(GROUP_IDS),
            &serde_json::to_vec(&ids).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?
    }
    for (mut c, mut doc) in connections {
        c.groups.remap(|name| ids.get(name).cloned());
        c.groups.write_synced(&mut doc);
        items.insert(format!("connection:{}", c.id), doc);
    }
    Ok((items, ids))
}

pub(super) fn group_key(key: &str) -> Result<hmac::Key, String> {
    Ok(hmac::Key::new(hmac::HMAC_SHA256, &decode(key)?))
}

pub(super) fn read_items(dir: &Path, key: &str) -> Result<Items, String> {
    let group_key = group_key(key)?;
    let (mut items, ids) = connection_items(dir, Some(&group_key), true)?;
    super::mcp::collect(dir, &group_key, &ids, &mut items)?;
    for (file, kind) in [(SCRIPTS, "script"), (RECENT, "recent")] {
        let rows: Vec<Value> = read_optional(&dir.join(file))?;
        for row in rows {
            let id = row["id"].as_str().ok_or("配置记录缺少 id")?;
            validate_id(id)?;
            if kind == "recent" {
                serde_json::from_value::<RecentConnectionMeta>(row.clone())
                    .map_err(|e| e.to_string())?;
                if !items.contains_key(&format!("connection:{id}")) {
                    continue;
                }
            } else {
                serde_json::from_value::<ScriptLibraryItem>(row.clone())
                    .map_err(|e| e.to_string())?;
            }
            if items.insert(format!("{kind}:{id}"), row).is_some() {
                return Err("本机存在重复的配置 ID".into());
            }
        }
    }
    for (id, ca) in load_ca_library(dir)? {
        if validated_ca_id(&ca)? != id {
            return Err("本机 CA 指纹不匹配".into());
        }
        items.insert(format!("ca:{id}"), json!(ca));
    }
    Ok(items)
}

fn validate_id(id: &str) -> Result<(), String> {
    let stem = id.split('.').next().unwrap_or("").to_ascii_lowercase();
    let reserved = matches!(stem.as_str(), "con" | "nul" | "prn" | "aux")
        || ["lpt", "com"].iter().any(|p| {
            stem.strip_prefix(p)
                .is_some_and(|s| s.len() == 1 && s.as_bytes()[0].is_ascii_digit())
        });
    if reserved
        || id.is_empty()
        || id.len() > 256
        || !id.as_bytes()[0].is_ascii_alphanumeric()
        || id.ends_with('.')
        || id.contains("..")
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err("配置条目 ID 无效".into());
    }
    Ok(())
}
fn groups(items: &Items) -> Result<BTreeMap<String, String>, String> {
    items
        .iter()
        .filter_map(|(k, v)| k.strip_prefix("group:").map(|id| (id, v)))
        .map(|(id, v)| {
            validate_id(id)?;
            let name = v["name"]
                .as_str()
                .filter(|v| !v.trim().is_empty())
                .ok_or("分组名称无效")?;
            Ok((id.to_owned(), name.to_owned()))
        })
        .collect()
}
pub(super) fn group_sort_key(group: &Value) -> (bool, u64) {
    let before_ungrouped = group["beforeUngrouped"].as_bool().unwrap_or(false);
    (
        !before_ungrouped,
        group["order"].as_u64().unwrap_or(u64::MAX),
    )
}

fn render(items: &Items) -> Result<BTreeMap<String, Value>, String> {
    let named = groups(items)?;
    let mut ids = BTreeMap::new();
    for (id, name) in &named {
        if ids.insert(name, id).is_some() {
            return Err(format!("存在同名分组：{name}"));
        }
    }
    let mut files = BTreeMap::new();
    let mut case_ids = BTreeSet::new();
    let (mut scripts, mut recents, mut cas) = (Vec::new(), Vec::new(), BTreeMap::new());
    for (key, value) in items {
        let (kind, id) = key.split_once(':').ok_or("配置条目格式无效")?;
        validate_id(id)?;
        match kind {
            "connection" => {
                let mut c: SavedConnection =
                    serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
                if c.id != id || !case_ids.insert(id.to_ascii_lowercase()) {
                    return Err("连接 ID 不一致或重复".into());
                }
                if let Some(pin) = &c.host_key_fingerprint {
                    crate::host_keys::validate_fingerprint(pin)?;
                }
                let mut doc = value.clone();
                c.groups.remap(|id| named.get(id).cloned());
                c.groups.write_to(&mut doc);
                files.insert(format!("{id}.json"), doc);
            }
            "group" | "mcp" => {}
            "script" => {
                let s: ScriptLibraryItem =
                    serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
                if s.id != id {
                    return Err("脚本 ID 无效".into());
                }
                scripts.push(value)
            }
            "recent" => {
                let r: RecentConnectionMeta =
                    serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
                if r.id != id {
                    return Err("最近连接 ID 无效".into());
                }
                recents.push(value)
            }
            "ca" => {
                let ca: CaMaterial =
                    serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
                if validated_ca_id(&ca)? != id {
                    return Err("CA 指纹不匹配".into());
                }
                cas.insert(id, value);
            }
            _ => return Err("未知配置条目类型".into()),
        }
    }
    let mut ordered: Vec<_> = named.iter().collect();
    let order_key = |id: &str| group_sort_key(&items[&format!("group:{id}")]);
    ordered.sort_by_key(|(id, _)| (order_key(id), *id));
    let ungrouped_index = ordered.partition_point(|(id, _)| !order_key(id).0);
    let mut names: Vec<_> = ordered.into_iter().map(|(_, name)| name.as_str()).collect();
    names.insert(ungrouped_index, "");
    files.insert(GROUPS.into(), json!(names));
    files.insert(GROUP_IDS.into(), json!(ids));
    files.insert(SCRIPTS.into(), json!(scripts));
    files.insert(RECENT.into(), json!(recents));
    files.insert(CA_LIBRARY_PATH.into(), json!(cas));
    Ok(files)
}
#[derive(Serialize, Deserialize)]
struct Edit {
    file: String,
    before: Option<Value>,
    after: Option<Value>,
}
#[derive(Serialize, Deserialize)]
struct Journal {
    state: SyncState,
    edits: Vec<Edit>,
}

fn is_connection(path: &str) -> bool {
    !path.starts_with('_') && path != CA_LIBRARY_PATH
}
fn existing(dir: &Path, file: &str) -> Result<Option<Value>, String> {
    let path = dir.join(file);
    if !path.try_exists().map_err(|e| e.to_string())? {
        return Ok(None);
    }
    let bytes = if is_connection(file) || file == CA_LIBRARY_PATH {
        connection_file::read(&path)?
    } else {
        fs::read(path).map_err(|e| e.to_string())?
    };
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|e| e.to_string())
}
pub(super) fn recover(dir: &Path) -> Result<(), String> {
    if let Some(j) = read_sealed::<Journal>(dir, JOURNAL)? {
        finish(dir, &j)?
    }
    Ok(())
}
fn finish(dir: &Path, j: &Journal) -> Result<(), String> {
    for edit in &j.edits {
        let current = existing(dir, &edit.file)?;
        // A retried journal must preserve a local edit made after a failed disk write.
        if current != edit.before || current == edit.after {
            continue;
        }
        let path = dir.join(&edit.file);
        if let Some(doc) = &edit.after {
            let bytes = serde_json::to_vec_pretty(doc).map_err(|e| e.to_string())?;
            if edit.file == CA_LIBRARY_PATH {
                write_ca_library_contents(dir, &bytes)?;
            } else if is_connection(&edit.file) {
                connection_file::write(&path, &bytes)?
            } else {
                if let Some(parent) = path.parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?
                }
                write_private_file(&path, &bytes).map_err(|e| e.to_string())?;
            }
        } else if current.is_some() {
            fs::remove_file(path).map_err(|e| e.to_string())?
        }
    }
    save_sealed(dir, super::STATE, &j.state)?;
    fs::remove_file(dir.join(JOURNAL)).map_err(|e| e.to_string())
}
pub(super) fn install(
    dir: &Path,
    before: &Items,
    after: &Items,
    state: &SyncState,
) -> Result<bool, String> {
    if before == after {
        save_sealed(dir, super::STATE, state)?;
        return Ok(false);
    }
    let old = render(before)?;
    let new = render(after)?;
    let mut edits = Vec::new();
    for file in old.keys().chain(new.keys()).collect::<BTreeSet<_>>() {
        if old.get(file) != new.get(file) {
            edits.push(Edit {
                file: file.clone(),
                before: existing(dir, file)?,
                after: new.get(file).cloned(),
            });
        }
    }
    let aliases = super::mcp::render(dir, before, after)?;
    let current = existing(dir, CONNECTION_IDS_FILE)?;
    if current.as_ref().unwrap_or(&json!([])) != &aliases {
        edits.push(Edit {
            file: CONNECTION_IDS_FILE.into(),
            before: current,
            after: Some(aliases),
        })
    }
    let journal = Journal {
        edits,
        state: state.clone(),
    };
    save_sealed(dir, JOURNAL, &journal)?;
    finish(dir, &journal)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ungrouped_position_round_trips_without_creating_a_group_identity() {
        let dir =
            std::env::temp_dir().join(format!("starssh-group-order-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let key = super::super::crypto::encode(&[7; 32]);
        for order in [
            json!(["", "a", "b"]),
            json!(["b", "", "a"]),
            json!(["a", "b", ""]),
        ] {
            fs::write(dir.join(GROUPS), order.to_string()).unwrap();
            let items = read_items(&dir, &key).unwrap();
            let merged =
                super::super::engine::merge(&mut SyncState::default(), &Items::new(), items);
            let files = render(&merged).unwrap();
            assert_eq!(files[GROUPS], order);
            assert_eq!(files[GROUP_IDS].as_object().unwrap().len(), 2);
            assert!(files[GROUP_IDS].get("").is_none());
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn reusing_a_group_name_after_rename_does_not_merge_the_two_ids() {
        let dir = std::env::temp_dir().join(format!("starssh-reuse-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let key = super::super::crypto::encode(&[7; 32]);
        fs::write(dir.join(GROUPS), r#"["","old"]"#).unwrap();
        let before = read_items(&dir, &key).unwrap();
        let first = before.keys().next().unwrap();
        let mut renamed = before.clone();
        renamed.get_mut(first).unwrap()["name"] = json!("renamed");
        install(&dir, &before, &renamed, &SyncState::default()).unwrap();
        fs::write(dir.join(GROUPS), r#"["","old","renamed"]"#).unwrap();
        let after = read_items(&dir, &key).unwrap();
        assert_eq!(after.len(), 2);
        assert_eq!(after[first]["name"], "renamed");
        assert_eq!(read_items(&dir, &key).unwrap(), after);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn recovering_the_ungrouped_position_preserves_synced_group_ids() {
        let dir =
            std::env::temp_dir().join(format!("starssh-group-repair-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let key = super::super::crypto::encode(&[7; 32]);
        let ids = json!({"b": "id-b", "a": "id-a"});
        fs::write(dir.join(GROUP_IDS), ids.to_string()).unwrap();
        for (stored, expected) in [
            (json!(["b", "", "a", ""]), json!(["b", "", "a"])),
            (json!(["b", "a"]), json!(["", "b", "a"])),
        ] {
            fs::write(dir.join(GROUPS), stored.to_string()).unwrap();
            let items = read_items(&dir, &key).unwrap();
            let files = render(&items).unwrap();
            assert_eq!(files[GROUPS], expected);
            assert_eq!(files[GROUP_IDS], ids);
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn startup_replays_a_pending_encrypted_ca_edit() {
        let dir = std::env::temp_dir().join(format!("starssh-ca-journal-{}", uuid::Uuid::new_v4()));
        let path = dir.join(CA_LIBRARY_PATH);
        write_ca_library_contents(&dir, b"{}").unwrap();
        let key = rcgen::KeyPair::generate().unwrap();
        let mut cert = rcgen::CertificateParams::default();
        cert.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
        let ca = CaMaterial {
            cert_pem: cert.self_signed(&key).unwrap().pem(),
            key_pem: key.serialize_pem(),
        };
        let id = validated_ca_id(&ca).unwrap();
        let after = json!({(id): ca});
        let mut state = SyncState::default();
        state.revision = 7;
        let journal = Journal {
            state,
            edits: vec![Edit {
                file: CA_LIBRARY_PATH.into(),
                before: Some(json!({})),
                after: Some(after.clone()),
            }],
        };
        save_sealed(&dir, JOURNAL, &journal).unwrap();

        super::super::recover_on_start(&dir).unwrap();
        assert_eq!(existing(&dir, CA_LIBRARY_PATH).unwrap(), Some(after));
        assert!(connection_file::is_encrypted(&fs::read(path).unwrap()));
        assert_eq!(super::super::engine::checkpoint(&dir).unwrap().revision, 7);
        assert!(!dir.join(JOURNAL).exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn pending_revocation_blocks_alias_edits_until_replay() {
        use crate::ai_ssh::{
            create_group_id, delete_connection_id, list_group_servers, set_connection_id_enabled,
        };
        let dir =
            std::env::temp_dir().join(format!("starssh-alias-journal-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join(GROUPS), r#"["","demo"]"#).unwrap();
        let first = create_group_id(&dir, "demo".into(), String::new()).unwrap();
        let second = create_group_id(&dir, "demo".into(), String::new()).unwrap();
        let key = super::super::crypto::encode(&[7; 32]);
        let before = read_items(&dir, &key).unwrap();
        let first_key = before
            .iter()
            .find(|(_, v)| v["id"] == first.id)
            .unwrap()
            .0
            .clone();
        let mut state = SyncState::default();
        state.base = before.clone();
        state.base.insert(first_key.clone(), Value::Null);
        let journal = Journal {
            state: state.clone(),
            edits: vec![Edit {
                file: CONNECTION_IDS_FILE.into(),
                before: existing(&dir, CONNECTION_IDS_FILE).unwrap(),
                after: Some(json!([second])),
            }],
        };
        save_sealed(&dir, JOURNAL, &journal).unwrap();
        assert!(list_group_servers(&dir, &first.id).is_err());
        assert!(set_connection_id_enabled(&dir, &second.id, false, None).is_err());
        assert!(delete_connection_id(&dir, &second.id).is_err());
        recover(&dir).unwrap();
        assert!(list_group_servers(&dir, &first.id).is_err());
        assert!(list_group_servers(&dir, &second.id).is_ok());
        // A stale copy of the file must not turn a known deletion into a fresh upload.
        let merged = super::super::engine::merge(&mut state, &before, Items::new());
        assert!(!merged.contains_key(&first_key));
        assert!(super::super::engine::diff(&state.base, &merged).is_empty());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn retry_partial_apply_preserves_a_subsequent_local_edit() {
        let dir =
            std::env::temp_dir().join(format!("starssh-sync-journal-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let mut state = SyncState::default();
        state.revision = 7;
        let group = Edit {
            file: GROUPS.into(),
            before: None,
            after: Some(json!(["", "remote"])),
        };
        let script = Edit {
            file: SCRIPTS.into(),
            before: None,
            after: Some(json!([])),
        };
        let journal = Journal {
            state,
            edits: vec![group, script],
        };
        save_sealed(&dir, JOURNAL, &journal).unwrap();
        // The first file was installed before interruption, then edited locally.
        write_private_file(&dir.join(GROUPS), br#"["", "local edit"]"#).unwrap();
        recover(&dir).unwrap();
        assert_eq!(
            existing(&dir, GROUPS).unwrap(),
            Some(json!(["", "local edit"]))
        );
        assert_eq!(existing(&dir, SCRIPTS).unwrap(), Some(json!([])));
        assert_eq!(super::super::engine::checkpoint(&dir).unwrap().revision, 7);
        assert!(!dir.join(JOURNAL).exists());
        recover(&dir).unwrap();
        fs::remove_dir_all(dir).unwrap();
    }
}
