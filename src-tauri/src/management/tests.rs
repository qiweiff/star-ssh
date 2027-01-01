use super::*;
use std::collections::HashSet;

#[test]
fn permissions_and_shapes_are_explicit() {
    let mut names = HashSet::new();
    let mut p = Policy {
        mode: Mode::Inspect,
        raw: false,
        device: false,
        actions: vec![],
        generation: String::new(),
    };
    for a in catalog::ACTIONS {
        assert!(names.insert(a.name));
        assert_eq!(p.allows(*a), a.read());
        assert!(a.validate(&json!({"connection":{"host":"other"}})).is_err());
        assert!(!a.label.is_empty());
    }
    p.mode = Mode::Operate;
    assert!(!p.allows(catalog::get("helper.prepare").unwrap()));
    p.mode = Mode::Custom;
    p.actions.push("helper.status".into());
    assert!(!p.allows(catalog::get("system.overview").unwrap()));
    assert!(p.allows(catalog::get("helper.status").unwrap()));
    assert!(catalog::get("system.overview")
        .unwrap()
        .validate(&json!({"details":"true"}))
        .is_err());
    assert!(catalog::get("ssh_write").is_err());
}
#[test]
fn discover_accepts_every_canonical_name_and_ignores_case() {
    for action in catalog::ACTIONS {
        let result = catalog::discover(&action.name.to_ascii_uppercase());
        assert!(
            result["actions"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v["name"] == action.name),
            "{}",
            action.name
        );
    }
    assert!(
        catalog::discover("compose.redisConnect")["examples"]["compose.redisConnect"].is_object()
    );
}
#[test]
fn projects_only_safe_scalars() {
    assert_eq!(
        catalog::project(
            &json!([{"id":"a","name":{"password":"hidden"},"privateKey":"hidden"}]),
            "id name"
        ),
        json!([{"id":"a"}])
    );
}
