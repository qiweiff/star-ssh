use super::*;
use serde_json::Map;

#[derive(Copy, Clone, Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub(super) enum Kind {
    Read,
    Routine,
    Review,
    Private,
}
use Kind::*;
#[derive(Copy, Clone, Serialize)]
pub(super) struct Action {
    pub name: &'static str,
    pub label: &'static str,
    pub kind: Kind,
    pub fields: &'static str,
    pub helper: bool,
}
impl Action {
    pub fn read(self) -> bool {
        self.kind == Read
    }
    pub fn approval(self) -> bool {
        matches!(self.kind, Review | Private)
    }
    pub fn validate(&self, args: &Value) -> Result<(), String> {
        let object = args.as_object().ok_or("args 必须是对象")?;
        if args.to_string().len() > 96 * 1024 {
            return Err("单次参数超过 96 KiB，请分段处理".into());
        }
        let mut names = Vec::new();
        for field in self.fields.split_whitespace() {
            let (key, ty) = field.split_once(':').unwrap_or((field, "string"));
            let k = key.trim_end_matches('?');
            names.push(k);
            let Some(v) = object.get(k) else {
                if k == key {
                    return Err(format!("缺少参数 {k}"));
                }
                continue;
            };
            let valid = match ty {
                "bool" => v.is_boolean(),
                "u32" => v.as_u64().is_some_and(|n| n <= u32::MAX as u64),
                "port" => v.as_u64().is_some_and(|n| (1..=65535).contains(&n)),
                "object" => v.is_object(),
                "strings" => v
                    .as_array()
                    .is_some_and(|a| a.len() <= 128 && a.iter().all(Value::is_string)),
                "text" => v.is_string(),
                "string" => v.as_str().is_some_and(|s| {
                    !s.trim().is_empty() && s.len() <= 4096 && !s.chars().any(char::is_control)
                }),
                allowed => v
                    .as_str()
                    .is_some_and(|s| allowed.split('|').any(|e| e == s)),
            };
            if !valid {
                return Err(format!("参数 {k} 要求 {ty}"));
            }
        }
        if object.keys().any(|k| !names.contains(&k.as_str())) {
            return Err("参数不在操作定义中，请先用 starssh_actions 查看字段".into());
        }
        Ok(())
    }
}
macro_rules! actions {
    ($($name:literal,$label:literal,$kind:ident,$helper:literal,$fields:literal;)*)=>{
        pub(super) const ACTIONS:&[Action]=&[$(Action{name:$name,label:$label,kind:$kind,helper:$helper,fields:$fields},)*];
    }
}
actions! {
"system.overview","查看服务器概览",Read,true,"details?:bool";
"helper.status","检查远端 helper 兼容性",Read,false,"";
"helper.prepare","安装或更新远端 helper",Review,false,"";
}
pub(super) fn get(name: &str) -> Result<Action, String> {
    ACTIONS
        .iter()
        .find(|a| a.name == name)
        .copied()
        .ok_or_else(|| "未知操作，请先调用 starssh_actions".to_owned())
}
pub(super) fn discover(search: &str) -> Value {
    let term = search.trim().to_lowercase();
    let actions: Vec<_> = ACTIONS
        .iter()
        .filter(|a| a.name.contains(&term) || a.label.to_lowercase().contains(&term))
        .collect();
    json!({"actions":actions,"usage":"字段之间用空格分隔，? 表示可选，省略类型为字符串。read 用 starssh_query，其余用 starssh_plan 和 starssh_apply。review、private 需在桌面「AI / MCP → 操作记录」确认。helper=true 需已启用且版本兼容。"})
}
pub(super) fn project(v: &Value, fields: &str) -> Value {
    if let Some(a) = v.as_array() {
        return Value::Array(a.iter().map(|row| project(row, fields)).collect());
    }
    Value::Object(
        fields
            .split_whitespace()
            .filter_map(|k| {
                v.get(k)
                    .filter(|x| {
                        !x.is_object()
                            && x.as_array().is_none_or(|a| a.iter().all(Value::is_string))
                    })
                    .map(|x| (k.to_owned(), x.clone()))
            })
            .collect::<Map<_, _>>(),
    )
}
