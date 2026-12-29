use super::shell_escape_arg;
use ipnet::IpNet;
use serde::{Deserialize, Serialize};
use std::net::IpAddr;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PublicKeyScope {
    source: IpAddr,
    kind: String,
    revision: String,
    addresses: Vec<String>,
}

fn valid_revision(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|c| c.is_ascii_hexdigit())
}

impl PublicKeyScope {
    pub(super) fn parse(line: &str) -> Option<Self> {
        let mut fields = line.split_ascii_whitespace();
        let source = fields.next()?.parse().ok()?;
        let kind = fields.next()?;
        let revision = fields.next()?;
        if !valid_revision(revision) {
            return None;
        }
        let addresses = match kind {
            "system" | "account" => vec![],
            "allowlist" | "restricted" | "legacy" => fields
                .next()?
                .split(',')
                .map(normalize_address)
                .collect::<Result<_, _>>()
                .ok()?,
            _ => return None,
        };
        fields.next().is_none().then(|| Self {
            source,
            kind: kind.to_owned(),
            revision: revision.to_owned(),
            addresses,
        })
    }
}

#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum PublicKeyChange {
    Account {
        revision: String,
    },
    Allowlist {
        revision: String,
        addresses: Vec<String>,
    },
}

fn normalize_address(value: &str) -> Result<String, String> {
    if let Ok(ip) = value.parse::<IpAddr>() {
        return Ok(ip.to_string());
    }
    let network = value
        .parse::<IpNet>()
        .map_err(|_| format!("IP 地址或 CIDR 网段无效：{value}"))?;
    if network.addr() != network.network() {
        return Err(format!("请填写网段的起始地址，例如 {}", network.trunc()));
    }
    Ok(network.to_string())
}

impl PublicKeyChange {
    pub(super) fn arguments(&self) -> Result<String, String> {
        let (revision, list) = match self {
            Self::Account { revision } => (revision, "account".to_string()),
            Self::Allowlist {
                revision,
                addresses,
            } => {
                if addresses.is_empty() {
                    return Err("启用 IP 白名单时请填写 IP 地址或 CIDR 网段".into());
                }
                let mut entries = Vec::new();
                for value in addresses {
                    let address = normalize_address(value)?;
                    if !entries.contains(&address) {
                        entries.push(address);
                    }
                }
                (revision, entries.join(","))
            }
        };
        if !valid_revision(revision) {
            return Err("请刷新 SSH 登录规则后重试".into());
        }
        Ok(format!(
            "{} {}",
            shell_escape_arg(revision),
            shell_escape_arg(&list)
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_explicit_account_change_clears_the_list() {
        let revision = "d".repeat(64);
        let result = PublicKeyChange::Account {
            revision: revision.clone(),
        }
        .arguments()
        .unwrap();
        assert!(result.ends_with("'account'"));
        for input in [
            serde_json::json!({"mode":"allowlist","revision":revision}),
            serde_json::json!({"mode":"account","revision":revision,"addresses":["::1"]}),
            serde_json::json!({"revision":revision}),
        ] {
            assert!(serde_json::from_value::<PublicKeyChange>(input).is_err());
        }
        for addresses in [
            vec![],
            vec![""],
            vec!["*"],
            vec!["!::1"],
            vec!["host"],
            vec!["::1\nMatch all"],
            vec!["10.0.0.1/24"],
            vec!["::/129"],
            vec!["::1,::2"],
        ] {
            assert!(PublicKeyChange::Allowlist {
                revision: revision.clone(),
                addresses: addresses.into_iter().map(String::from).collect(),
            }
            .arguments()
            .is_err());
        }
    }

    #[test]
    fn reads_legacy_and_managed_scopes_and_normalizes_dual_stack_lists() {
        let revision = "c".repeat(64);
        for kind in ["system", "account", "legacy", "restricted", "allowlist"] {
            let list = match kind {
                "system" | "account" => "",
                "legacy" => "192.0.2.1",
                _ => "192.0.2.0/24,2001:db8::/32",
            };
            let row = format!("192.0.2.1 {kind} {revision} {list}");
            let scope = PublicKeyScope::parse(&row).unwrap();
            assert_eq!(scope.addresses.join(","), list);
            assert_eq!(scope.kind, kind);
        }
        assert!(PublicKeyScope::parse(&format!("::1 allowlist {revision}")).is_none());
        let change = PublicKeyChange::Allowlist {
            revision,
            addresses: [
                "192.0.2.0/24",
                "2001:0db8::/32",
                "::1",
                "0:0::1",
                "198.51.100.1",
            ]
            .map(str::to_string)
            .to_vec(),
        };
        assert!(change
            .arguments()
            .unwrap()
            .ends_with("'192.0.2.0/24,2001:db8::/32,::1,198.51.100.1'"));
    }
}
