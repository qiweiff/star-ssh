use super::{parse_addr, start_port_forward, stop_port_forward, ForwardAddr, PortForwardState};
use crate::{file_replace::LocalDownload, paths::ensure_data_dir, session::SshState};
use serde::{Deserialize, Serialize};
use std::{fs::File, io::ErrorKind, path::Path};
use tauri::{AppHandle, State};

const RULES_FILE: &str = "_port_forward_rules.json";

#[derive(Clone, Deserialize, PartialEq, Serialize)]
pub(crate) struct PortForwardConnection {
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) username: String,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum ForwardType {
    Local,
    Remote,
}

#[derive(Deserialize, Serialize)]
struct SavedRule {
    connection: PortForwardConnection,
    rule: PortForwardRule,
}

#[derive(Deserialize, Serialize)]
pub(super) struct PortForwardRule {
    pub(super) id: String,
    pub(super) forward_type: ForwardType,
    pub(super) listen_addr: ForwardAddr,
    pub(super) target_addr: ForwardAddr,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreatePortForwardRequest {
    forward_type: ForwardType,
    listen_addr: String,
    target_addr: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PortForwardRuleInfo {
    id: String,
    forward_type: ForwardType,
    listen_addr: String,
    target_addr: String,
    enabled: bool,
    in_this_session: bool,
}

#[tauri::command]
pub(crate) fn list_ssh_port_forwards(
    app: AppHandle,
    state: State<'_, SshState>,
    session_id: String,
) -> Result<Vec<PortForwardRuleInfo>, String> {
    let (connection, _) = state.port_forward_session(&session_id)?;
    Ok(read_rules(&ensure_data_dir(&app)?.join(RULES_FILE))?
        .into_iter()
        .filter(|saved| saved.connection == connection)
        .map(|saved| {
            let rule = saved.rule;
            let running = state.port_forward_state.running(&rule.id);
            let listen_addr = running
                .as_ref()
                .map_or(&rule.listen_addr, |forward| &forward.listen_addr);
            PortForwardRuleInfo {
                id: rule.id,
                forward_type: rule.forward_type,
                listen_addr: listen_addr.to_string(),
                target_addr: rule.target_addr.to_string(),
                enabled: running.is_some(),
                in_this_session: running.as_ref().is_some_and(|r| r.session_id == session_id),
            }
        })
        .collect())
}

#[tauri::command]
pub(crate) async fn create_ssh_port_forward(
    app: AppHandle,
    state: State<'_, SshState>,
    session_id: String,
    request: CreatePortForwardRequest,
) -> Result<(), String> {
    let rule = PortForwardRule {
        id: uuid::Uuid::new_v4().to_string(),
        forward_type: request.forward_type,
        listen_addr: parse_addr(&request.listen_addr)?,
        target_addr: parse_addr(&request.target_addr)?,
    };
    if rule.target_addr.port == 0 {
        return Err("目标端口必须在 1 到 65535 之间".into());
    }

    let forwards = &state.port_forward_state;
    let _updates = forwards.rule_updates.lock().await;
    let (connection, session) = state.port_forward_session(&session_id)?;
    let path = ensure_data_dir(&app)?.join(RULES_FILE);
    let mut rules = read_rules(&path)?;
    if rules.iter().any(|saved| {
        saved.connection == connection
            && saved.rule.forward_type == rule.forward_type
            && saved.rule.listen_addr == rule.listen_addr
            && saved.rule.target_addr == rule.target_addr
    }) {
        return Err("此端口转发规则已存在".into());
    }

    let running = start_port_forward(&app, session, session_id, &rule).await?;
    rules.push(SavedRule { connection, rule });
    if let Err(error) = write_rules(&path, &rules) {
        if let Err(stop_error) = stop_port_forward(forwards, &running.id).await {
            return Err(format!("{error}\n关闭转发失败：{stop_error}"));
        }
        return Err(error);
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn set_ssh_port_forward_enabled(
    app: AppHandle,
    state: State<'_, SshState>,
    session_id: String,
    id: String,
    enabled: bool,
) -> Result<(), String> {
    change_forward(app, state, session_id, id, enabled, false).await
}

fn require_owner(forwards: &PortForwardState, id: &str, session: &str) -> Result<(), String> {
    if forwards
        .running(id)
        .is_some_and(|r| r.session_id != session)
    {
        return Err("规则由其他桌面会话持有".into());
    }
    Ok(())
}

pub(crate) async fn change_forward(
    app: AppHandle,
    state: State<'_, SshState>,
    session_id: String,
    id: String,
    enabled: bool,
    own_only: bool,
) -> Result<(), String> {
    let forwards = &state.port_forward_state;
    let _updates = forwards.rule_updates.lock().await;
    if own_only {
        require_owner(forwards, &id, &session_id)?;
    }
    let (connection, session) = state.port_forward_session(&session_id)?;
    let rules = read_rules(&ensure_data_dir(&app)?.join(RULES_FILE))?;
    let rule = rules
        .iter()
        .find(|saved| saved.connection == connection && saved.rule.id == id)
        .map(|saved| &saved.rule)
        .ok_or("端口转发规则不存在")?;

    if enabled {
        if forwards.running(&id).is_none() {
            start_port_forward(&app, session, session_id, rule).await?;
        }
    } else {
        stop_rule(forwards, &id).await?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn delete_ssh_port_forward(
    app: AppHandle,
    state: State<'_, SshState>,
    session_id: String,
    id: String,
) -> Result<(), String> {
    remove_forward(app, state, session_id, id, false).await
}
pub(crate) async fn remove_forward(
    app: AppHandle,
    state: State<'_, SshState>,
    session_id: String,
    id: String,
    own_only: bool,
) -> Result<(), String> {
    let forwards = &state.port_forward_state;
    let _updates = forwards.rule_updates.lock().await;
    if own_only {
        require_owner(forwards, &id, &session_id)?;
    }
    let (connection, _) = state.port_forward_session(&session_id)?;
    let path = ensure_data_dir(&app)?.join(RULES_FILE);
    let mut rules = read_rules(&path)?;
    let count = rules.len();
    rules.retain(|saved| saved.connection != connection || saved.rule.id != id);
    if rules.len() < count {
        stop_rule(forwards, &id).await?;
        write_rules(&path, &rules)?;
    }
    Ok(())
}

async fn stop_rule(forwards: &PortForwardState, id: &str) -> Result<(), String> {
    if let Some(running) = forwards.running(id) {
        stop_port_forward(forwards, &running.id).await?;
    }
    Ok(())
}

fn read_rules(path: &Path) -> Result<Vec<SavedRule>, String> {
    match File::open(path) {
        Ok(file) => {
            serde_json::from_reader(file).map_err(|error| format!("读取端口转发规则失败：{error}"))
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(format!("读取端口转发规则失败：{error}")),
    }
}

fn write_rules(path: &Path, rules: &[SavedRule]) -> Result<(), String> {
    let mut staged =
        LocalDownload::new(path).map_err(|error| format!("保存端口转发规则失败：{error}"))?;
    serde_json::to_writer_pretty(staged.file.as_mut().expect("staged file is open"), rules)
        .map_err(|error| format!("保存端口转发规则失败：{error}"))?;
    staged
        .commit()
        .map_err(|error| format!("保存端口转发规则失败：{error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn persists_configured_addresses_and_removes_deleted_rules() {
        let path =
            std::env::temp_dir().join(format!("star-ssh-forwards-{}.json", uuid::Uuid::new_v4()));
        assert!(read_rules(&path).unwrap().is_empty());

        let connection = PortForwardConnection {
            host: "example.test".into(),
            port: 22,
            username: "dev".into(),
        };
        let rule = PortForwardRule {
            id: "saved-rule".into(),
            forward_type: ForwardType::Remote,
            listen_addr: parse_addr("0").unwrap(),
            target_addr: parse_addr("[::1]:8080").unwrap(),
        };
        write_rules(
            &path,
            &[SavedRule {
                connection: connection.clone(),
                rule,
            }],
        )
        .unwrap();

        let saved = read_rules(&path).unwrap();
        assert_eq!(saved.len(), 1);
        assert!(saved[0].connection == connection);
        assert_eq!(saved[0].rule.id, "saved-rule");
        assert!(saved[0].rule.forward_type == ForwardType::Remote);
        assert_eq!(saved[0].rule.listen_addr.to_string(), "127.0.0.1:0");
        assert_eq!(saved[0].rule.target_addr.to_string(), "[::1]:8080");

        write_rules(&path, &[]).unwrap();
        assert!(read_rules(&path).unwrap().is_empty());
        fs::remove_file(path).unwrap();
    }
}
