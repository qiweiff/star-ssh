use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeSet;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Position {
    group: String,
    order: u64,
}

// Keep the original group/order pair so single-group records have no sync diff.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", try_from = "StoredGroups")]
pub(crate) struct ConnectionGroups {
    group: String,
    order: u64,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    extra_groups: Vec<Position>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredGroups {
    group: String,
    order: u64,
    #[serde(default)]
    extra_groups: Vec<Position>,
    extra_group_ids: Option<Vec<Position>>,
}

impl TryFrom<StoredGroups> for ConnectionGroups {
    type Error = &'static str;

    fn try_from(mut value: StoredGroups) -> Result<Self, Self::Error> {
        // Older clients modify only the first group on drag and pass through
        // the other IDs. Moving to an existing group must not duplicate it.
        if let Some(mut ids) = value.extra_group_ids {
            if !value.extra_groups.is_empty() {
                return Err("连接同时包含分组名称与同步 ID");
            }
            ids.retain(|p| !value.group.is_empty() && p.group != value.group);
            value.extra_groups = ids;
        }
        let mut seen = BTreeSet::from([&value.group]);
        for p in &value.extra_groups {
            if value.group.is_empty() || p.group.trim().is_empty() || !seen.insert(&p.group) {
                return Err("连接分组重复或包含空的分组名称");
            }
        }
        Ok(Self {
            group: value.group,
            order: value.order,
            extra_groups: value.extra_groups,
        })
    }
}

impl ConnectionGroups {
    pub(crate) fn selected(names: Vec<String>, previous: Option<&Self>, now: u64) -> Self {
        let mut seen = BTreeSet::new();
        let mut positions = names
            .into_iter()
            .map(|name| name.trim().to_owned())
            .filter(|name| !name.is_empty() && seen.insert(name.clone()))
            .map(|group| Position {
                order: previous.and_then(|old| old.order_in(&group)).unwrap_or(now),
                group,
            });
        let first = positions.next().unwrap_or_else(|| Position {
            group: String::new(),
            order: previous.and_then(|old| old.order_in("")).unwrap_or(now),
        });
        Self {
            group: first.group,
            order: first.order,
            extra_groups: positions.collect(),
        }
    }

    pub(crate) fn names(&self) -> impl Iterator<Item = &str> {
        std::iter::once(self.group.as_str())
            .chain(self.extra_groups.iter().map(|p| p.group.as_str()))
    }

    pub(crate) fn first(&self) -> (&str, u64) {
        (&self.group, self.order)
    }

    pub(crate) fn order_in(&self, group: &str) -> Option<u64> {
        if group == self.group {
            Some(self.order)
        } else {
            self.extra_groups
                .iter()
                .find(|p| p.group == group)
                .map(|p| p.order)
        }
    }

    pub(crate) fn contains(&self, group: &str) -> bool {
        self.order_in(group).is_some()
    }

    pub(crate) fn set_order(&mut self, group: &str, order: u64) {
        if self.group == group {
            self.order = order;
        } else if let Some(p) = self.extra_groups.iter_mut().find(|p| p.group == group) {
            p.order = order;
        }
    }

    pub(crate) fn move_from(
        &mut self,
        source: &str,
        target: &str,
        keep_source: bool,
    ) -> Result<(), String> {
        if !self.contains(source) {
            return Err("连接分组已变化，请刷新后重试".into());
        }
        if source == target {
            return Ok(());
        }
        if self.contains(target) {
            return Err("该连接已在目标分组中".into());
        }
        if target.is_empty() && (!self.extra_groups.is_empty() || keep_source) {
            return Err("请在编辑连接中清空所有分组，再移至未分组".into());
        }
        if keep_source && !source.is_empty() {
            self.extra_groups.push(Position {
                group: target.into(),
                order: 0,
            });
        } else if source == self.group {
            self.group = target.into();
        } else if let Some(p) = self.extra_groups.iter_mut().find(|p| p.group == source) {
            p.group = target.into();
        }
        Ok(())
    }

    // Sync uses stable IDs in every position. If a group disappeared on
    // another device, retain the other memberships and their own order.
    pub(crate) fn remap(&mut self, mut lookup: impl FnMut(&str) -> Option<String>) {
        let primary = lookup(&self.group);
        self.extra_groups.retain_mut(|p| {
            if let Some(group) = lookup(&p.group) {
                p.group = group;
                true
            } else {
                false
            }
        });
        if let Some(group) = primary {
            self.group = group;
        } else if !self.extra_groups.is_empty() {
            let first = self.extra_groups.remove(0);
            self.group = first.group;
            self.order = first.order;
        } else {
            self.group.clear();
        }
    }

    pub(crate) fn write_to(&self, doc: &mut Value) {
        self.write_fields(doc, "extraGroups");
    }

    pub(crate) fn write_synced(&self, doc: &mut Value) {
        self.write_fields(doc, "extraGroupIds");
    }

    fn write_fields(&self, doc: &mut Value, extra_key: &str) {
        doc["group"] = json!(self.group);
        doc["order"] = json!(self.order);
        if let Some(fields) = doc.as_object_mut() {
            fields.remove("extraGroups");
            fields.remove("extraGroupIds");
        }
        if !self.extra_groups.is_empty() {
            doc[extra_key] = json!(self.extra_groups);
        }
    }

    // v0.2.1 can leave the first group as a local name and the rest as
    // opaque sync IDs. Resolve only those IDs, never guess from a name.
    pub(crate) fn restore_local_extras(
        doc: &mut Value,
        names: &std::collections::BTreeMap<String, String>,
    ) -> Result<(), String> {
        let mut positions: Vec<Position> =
            serde_json::from_value(doc["extraGroupIds"].take()).map_err(|e| e.to_string())?;
        let primary = doc["group"].as_str().unwrap_or("");
        positions.retain_mut(|p| {
            let Some(name) = names.get(&p.group) else {
                return false;
            };
            if primary.is_empty() || primary == name {
                return false;
            }
            p.group.clone_from(name);
            true
        });
        doc.as_object_mut().unwrap().remove("extraGroupIds");
        if !positions.is_empty() {
            doc["extraGroups"] = json!(positions);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn editing_memberships_preserves_each_existing_position() {
        let legacy = json!({"group":"A","order":3});
        let single: ConnectionGroups = serde_json::from_value(legacy.clone()).unwrap();
        assert_eq!(json!(single), legacy);
        let multiple = ConnectionGroups::selected(
            vec!["B".into(), " A ".into(), "B".into(), "".into()],
            Some(&single),
            11,
        );
        assert_eq!(
            json!(multiple),
            json!({"group":"B","order":11,"extraGroups":[{"group":"A","order":3}]})
        );
        let removed = ConnectionGroups::selected(vec!["A".into()], Some(&multiple), 12);
        assert_eq!(json!(removed), legacy);
        let empty = ConnectionGroups::selected(vec![], Some(&removed), 13);
        assert_eq!(json!(empty), json!({"group":"","order":13}));
        assert!(empty.contains(""));
        assert!(!multiple.contains(""));
    }

    #[test]
    fn duplicate_or_ambiguous_groups_are_rejected_on_import() {
        for (first, second) in [("A", "A"), ("", "A"), ("A", "")] {
            let value =
                json!({"group":first, "order":0, "extraGroups":[{"group":second,"order":1}]});
            assert!(serde_json::from_value::<ConnectionGroups>(value).is_err());
        }
    }
}
