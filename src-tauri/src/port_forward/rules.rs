use super::{
    parse_addr, start_port_forward, stop_port_forward, ForwardAddr, ForwardLink, ForwardOwner,
    PortForwardState,
};
use crate::{file_replace::LocalDownload, paths::ensure_data_dir, session::SshState};
use serde::{Deserialize, Serialize};
use std::{
    fs::File,
    io::ErrorKind,
    path::{Path, PathBuf},
};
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

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PortForwardRuleInfo {
    id: String,
    forward_type: ForwardType,
    listen_addr: String,
    target_addr: String,
    enabled: bool,
    in_this_session: bool,
    mcp_managed: bool,
}

#[tauri::command]
pub(crate) fn list_ssh_port_forwards(
    app: AppHandle,
    state: State<'_, SshState>,
    session_id: String,
) -> Result<Vec<PortForwardRuleInfo>, String> {
    RuleContext::desktop(&app, &state, session_id)?.list()
}

#[tauri::command]
pub(crate) async fn create_ssh_port_forward(
    app: AppHandle,
    state: State<'_, SshState>,
    session_id: String,
    request: CreatePortForwardRequest,
) -> Result<(), String> {
    RuleContext::desktop(&app, &state, session_id)?
        .create(request)
        .await
}

#[tauri::command]
pub(crate) async fn set_ssh_port_forward_enabled(
    app: AppHandle,
    state: State<'_, SshState>,
    session_id: String,
    id: String,
    enabled: bool,
) -> Result<(), String> {
    RuleContext::desktop(&app, &state, session_id)?
        .change(&id, enabled, None)
        .await
}

#[tauri::command]
pub(crate) async fn delete_ssh_port_forward(
    app: AppHandle,
    state: State<'_, SshState>,
    session_id: String,
    id: String,
) -> Result<(), String> {
    RuleContext::desktop(&app, &state, session_id)?
        .remove(&id, None)
        .await
}

// Persist the endpoint and rule as before. Ownership is only for the running
// listener, and is never taken from an MCP argument or a persisted session ID.
pub(crate) struct RuleContext<'a> {
    state: &'a SshState,
    path: PathBuf,
    connection: PortForwardConnection,
    owner: ForwardOwner,
}

impl<'a> RuleContext<'a> {
    fn desktop(app: &AppHandle, state: &'a SshState, id: String) -> Result<Self, String> {
        let (connection, _) = state.port_forward_session(&id)?;
        Ok(Self {
            state,
            path: ensure_data_dir(app)?.join(RULES_FILE),
            connection,
            owner: ForwardOwner::Desktop(id),
        })
    }

    pub(crate) fn background(
        state: &'a SshState,
        root: &Path,
        connection: PortForwardConnection,
        grant: crate::management::ForwardGrant,
    ) -> Self {
        Self {
            state,
            path: root.join(RULES_FILE),
            connection,
            owner: ForwardOwner::Mcp(grant),
        }
    }

    async fn connect(&self) -> Result<ForwardLink, String> {
        match &self.owner {
            ForwardOwner::Desktop(id) => {
                Ok(ForwardLink::Desktop(self.state.port_forward_session(id)?.1))
            }
            ForwardOwner::Mcp(grant) => grant.connect().await.map(ForwardLink::Mcp),
        }
    }

    fn verify(&self) -> Result<(), String> {
        match &self.owner {
            ForwardOwner::Desktop(id) => self.state.port_forward_session(id).map(|_| ()),
            ForwardOwner::Mcp(grant) => grant.verify(),
        }
    }

    pub(crate) fn list(&self) -> Result<Vec<PortForwardRuleInfo>, String> {
        self.verify()?;
        Ok(read_rules(&self.path)?
            .into_iter()
            .filter(|saved| saved.connection == self.connection)
            .map(|saved| self.info(&saved.rule))
            .collect())
    }

    fn info(&self, rule: &PortForwardRule) -> PortForwardRuleInfo {
        let running = self.state.port_forward_state.running(&rule.id);
        let listen_addr = running
            .as_ref()
            .map_or(&rule.listen_addr, |forward| &forward.listen_addr);
        PortForwardRuleInfo {
            id: rule.id.clone(),
            forward_type: rule.forward_type,
            listen_addr: listen_addr.to_string(),
            target_addr: rule.target_addr.to_string(),
            enabled: running.is_some(),
            in_this_session: running
                .as_ref()
                .is_some_and(|r| self.owner.matches(&r.owner)),
            mcp_managed: running
                .as_ref()
                .is_some_and(|r| matches!(r.owner, ForwardOwner::Mcp(_))),
        }
    }

    // Compare inside the same rule update lock as the mutation. Desktop
    // changes can happen while the MCP plan waits for approval.
    fn check_snapshot(
        &self,
        rule: &PortForwardRule,
        expected: Option<&PortForwardRuleInfo>,
    ) -> Result<(), String> {
        if matches!(self.owner, ForwardOwner::Mcp(_)) && expected != Some(&self.info(rule)) {
            return Err("转发规则已变化，请重新生成计划".into());
        }
        Ok(())
    }

    pub(crate) async fn create(&self, request: CreatePortForwardRequest) -> Result<(), String> {
        let rule = PortForwardRule {
            id: uuid::Uuid::new_v4().to_string(),
            forward_type: request.forward_type,
            listen_addr: parse_addr(&request.listen_addr)?,
            target_addr: parse_addr(&request.target_addr)?,
        };
        if rule.target_addr.port == 0 {
            return Err("目标端口必须在 1 到 65535 之间".into());
        }
        // Authentication can require user input. Don't hold the global rule lock while waiting.
        let link = self.connect().await?;
        let forwards = &self.state.port_forward_state;
        let _updates = forwards.rule_updates.lock().await;
        self.verify()?;
        let mut rules = read_rules(&self.path)?;
        if rules.iter().any(|saved| {
            saved.connection == self.connection
                && saved.rule.forward_type == rule.forward_type
                && saved.rule.listen_addr == rule.listen_addr
                && saved.rule.target_addr == rule.target_addr
        }) {
            return Err("此端口转发规则已存在".into());
        }
        let running = start_port_forward(self.state, &self.owner, link, &rule).await?;
        rules.push(SavedRule {
            connection: self.connection.clone(),
            rule,
        });
        if let Err(error) = write_rules(&self.path, &rules) {
            if let Err(stop_error) = stop_port_forward(forwards, &running.id).await {
                return Err(format!("{error}\n关闭转发失败：{stop_error}"));
            }
            return Err(error);
        }
        Ok(())
    }

    fn require_owner(&self, id: &str) -> Result<(), String> {
        if matches!(self.owner, ForwardOwner::Mcp(_))
            && self
                .state
                .port_forward_state
                .running(id)
                .is_some_and(|running| !self.owner.matches(&running.owner))
        {
            return Err("转发由其他会话持有".into());
        }
        Ok(())
    }

    pub(crate) async fn change(
        &self,
        id: &str,
        enabled: bool,
        expected: Option<&PortForwardRuleInfo>,
    ) -> Result<(), String> {
        self.require_owner(id)?;
        let link = if enabled {
            Some(self.connect().await?)
        } else {
            None
        };
        let forwards = &self.state.port_forward_state;
        let _updates = forwards.rule_updates.lock().await;
        self.verify()?;
        self.require_owner(id)?;
        let rules = read_rules(&self.path)?;
        let rule = rules
            .iter()
            .find(|saved| saved.connection == self.connection && saved.rule.id == id)
            .map(|saved| &saved.rule)
            .ok_or("端口转发规则不存在")?;
        self.check_snapshot(rule, expected)?;
        if let Some(link) = link {
            if forwards.running(id).is_none() {
                start_port_forward(self.state, &self.owner, link, rule).await?;
            }
        } else {
            stop_rule(forwards, id).await?;
        }
        Ok(())
    }

    pub(crate) async fn remove(
        &self,
        id: &str,
        expected: Option<&PortForwardRuleInfo>,
    ) -> Result<(), String> {
        let forwards = &self.state.port_forward_state;
        let _updates = forwards.rule_updates.lock().await;
        self.verify()?;
        self.require_owner(id)?;
        let mut rules = read_rules(&self.path)?;
        if let Some(index) = rules
            .iter()
            .position(|saved| saved.connection == self.connection && saved.rule.id == id)
        {
            self.check_snapshot(&rules[index].rule, expected)?;
            rules.remove(index);
            stop_rule(forwards, id).await?;
            write_rules(&self.path, &rules)?;
        } else if expected.is_some() {
            return Err("转发规则已变化，请重新生成计划".into());
        }
        Ok(())
    }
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
