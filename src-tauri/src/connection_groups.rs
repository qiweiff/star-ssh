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
    // "" is the built-in default group. When it is the only group, use
    // group/order as before. Mixed membership needs a separate position:
    // v0.2.2 rejects empty names in extraGroups and sync IDs.
    #[serde(skip_serializing_if = "Option::is_none")]
    default_group_order: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredGroups {
    group: String,
    order: u64,
    #[serde(default)]
    extra_groups: Vec<Position>,
    extra_group_ids: Option<Vec<Position>>,
    default_group_order: Option<u64>,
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
        if value.group.is_empty() {
            // An older client may have moved the connection back to the
            // default group while preserving this otherwise unknown field.
            value.default_group_order = None;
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
            default_group_order: value.default_group_order,
        })
    }
}

impl ConnectionGroups {
    pub(crate) fn selected(names: Vec<String>, previous: Option<&Self>, now: u64) -> Self {
        let mut seen = BTreeSet::new();
        let names = names
            .into_iter()
            .filter(|name| name.is_empty() || !name.trim().is_empty())
            .map(|name| name.trim().to_owned())
            .filter(|name| seen.insert(name.clone()))
            .collect();
        Self::from_names(names, previous, now)
    }

    fn from_names(names: Vec<String>, previous: Option<&Self>, fallback_order: u64) -> Self {
        let include_default = names.iter().any(String::is_empty);
        let order_in = |name: &str| {
            previous
                .and_then(|old| old.order_in(name))
                .unwrap_or(fallback_order)
        };
        let mut positions = names
            .into_iter()
            .filter(|name| !name.is_empty())
            .map(|group| Position {
                order: order_in(&group),
                group,
            });
        let Some(first) = positions.next() else {
            return Self {
                order: order_in(""),
                ..Self::default()
            };
        };
        Self {
            group: first.group,
            order: first.order,
            extra_groups: positions.collect(),
            default_group_order: include_default.then(|| order_in("")),
        }
    }

    pub(crate) fn names(&self) -> impl Iterator<Item = &str> {
        std::iter::once(self.group.as_str())
            .chain(self.extra_groups.iter().map(|p| p.group.as_str()))
            .chain(self.default_group_order.map(|_| ""))
    }

    pub(crate) fn first(&self) -> (&str, u64) {
        (&self.group, self.order)
    }

    pub(crate) fn order_in(&self, group: &str) -> Option<u64> {
        if group == self.group {
            Some(self.order)
        } else if group.is_empty() {
            self.default_group_order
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
        } else if group.is_empty() {
            if let Some(position) = &mut self.default_group_order {
                *position = order;
            }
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
        let order = self
            .order_in(source)
            .ok_or("连接分组已变化，请刷新后重试")?;
        if source == target {
            return Ok(());
        }
        if self.contains(target) {
            return Err("该连接已在目标分组中".into());
        }
        let mut names: Vec<_> = self.names().map(str::to_owned).collect();
        if keep_source {
            names.push(target.into());
        } else if let Some(name) = names.iter_mut().find(|name| *name == source) {
            *name = target.into();
        }
        // Preserve exact stored names and the order of unaffected memberships.
        // Renames keep the source position. Drops set the destination order later.
        *self = Self::from_names(names, Some(self), order);
        Ok(())
    }

    // Sync uses stable IDs in every position. If a group disappeared on
    // another device, retain the other memberships and their own order.
    pub(crate) fn remap(&mut self, mut lookup: impl FnMut(&str) -> Option<String>) {
        if self.group.is_empty() {
            return;
        }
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
            if let Some(order) = self.default_group_order.take() {
                self.order = order;
            }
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
            fields.remove("defaultGroupOrder");
        }
        if let Some(order) = self.default_group_order {
            doc["defaultGroupOrder"] = json!(order);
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
            json!({"group":"B","order":11,"extraGroups":[{"group":"A","order":3}],"defaultGroupOrder":11})
        );
        let removed = ConnectionGroups::selected(vec!["A".into()], Some(&multiple), 12);
        assert_eq!(json!(removed), legacy);
        let empty = ConnectionGroups::selected(vec![], Some(&removed), 13);
        assert_eq!(json!(empty), json!({"group":"","order":13}));
        assert!(empty.contains(""));
        assert!(multiple.contains(""));
        assert!(!removed.contains(""));
    }

    #[test]
    fn default_membership_survives_drag_and_removal_of_the_last_named_group() {
        let mut groups = ConnectionGroups::selected(vec![], None, 0);
        groups.move_from("", "默认分组", true).unwrap();
        groups.set_order("默认分组", 8);
        assert_eq!(groups.names().collect::<Vec<_>>(), ["默认分组", ""]);
        assert_eq!(groups.order_in(""), Some(0));
        let mut doc = json!({"other":true});
        groups.write_to(&mut doc);
        let mut restored: ConnectionGroups = serde_json::from_value(doc.clone()).unwrap();
        assert_eq!(restored, groups);
        restored.remap(|_| None);
        restored.write_to(&mut doc);
        assert_eq!(doc, json!({"group":"", "order":0, "other":true}));
        restored.move_from("", "A", false).unwrap();
        assert_eq!(restored.names().collect::<Vec<_>>(), ["A"]);
        restored.move_from("A", "", false).unwrap();
        assert_eq!(restored.names().collect::<Vec<_>>(), [""]);
    }

    #[test]
    fn clearing_selection_falls_back_to_one_default_position() {
        let mixed = ConnectionGroups::selected(vec!["".into(), "A".into(), "".into()], None, 4);
        assert_eq!(mixed.names().collect::<Vec<_>>(), ["A", ""]);
        let cleared = ConnectionGroups::selected(vec!["  ".into()], Some(&mixed), 9);
        assert_eq!(json!(cleared), json!({"group":"", "order":4}));
        let stale = json!({"group":"", "order":2, "defaultGroupOrder":4});
        let loaded: ConnectionGroups = serde_json::from_value(stale).unwrap();
        assert_eq!(json!(loaded), json!({"group":"", "order":2}));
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
