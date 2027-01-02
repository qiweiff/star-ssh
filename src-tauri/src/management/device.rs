//! Profile operations run only in the authenticated StarSSH desktop.
use super::*;
use crate::{
    app_update as update,
    models::{SavedConnection, ScriptLibraryItem},
    preferences as prefs, saved_connections as db, ssh_management as ssh,
};
use catalog::project;
use tauri::{Emitter, Manager};

pub(super) fn preview(a: Action, args: &Value, p: &mut Value) -> Result<(), String> {
    match a.name {
        "key.delete" | "connection.delete" | "key.export" | "connection.export"
        | "script.delete" => p["confirmation"] = args["id"].clone(),
        "group.save" => {
            group_order(args)?;
        }
        "group.delete" => p["confirmation"] = args["group"].clone(),
        "sync.restore" => p["confirmation"] = json!(args["revision"].to_string()),
        "desktop.install" => p["confirmation"] = args["version"].clone(),
        _ => {}
    }
    let warning = match a.name {
        "key.delete" => "仅删除本机密钥，请先确认已备份可用的登录凭据",
        "key.export" if args["public"] == false => "将私钥写入你在本机指定的新文件",
        "connection.export" => "将登录信息明文导出到你在本机指定的新文件",
        "connection.create" | "connection.import" | "connection.edit" | "connection.move"
        | "connection.delete" | "group.save" | "group.rename" | "group.delete" => {
            "分组成员变化会影响已授权的分组 ID。配置更改可能同步到其他设备"
        }
        "sync.restore" => "将恢复历史版本并影响其他设备",
        "desktop.install" => "安装将退出并重启 StarSSH。请先保存工作并结束传输",
        "preferences.set" => "此项会改变本机偏好设置，请核对自动确认与通知选项",
        _ => "此操作涉及本机配置",
    };
    p["warning"] = json!(warning);
    Ok(())
}

fn check_revision(args: &Value, rev: &str) -> Result<(), String> {
    if args["expectedRevision"] != rev {
        return Err("数据版本已变化，请重新查询".into());
    }
    Ok(())
}
fn scripts_revision(s: &[ScriptLibraryItem]) -> String {
    digest(&json!(s))
}
// Only a local desktop approval may see script bodies. The MCP catalog exposes summaries.
pub(super) fn script_choices(app: AppHandle) -> Result<Value, String> {
    let rows = db::list_script_library(app)?;
    Ok(json!({"revision":scripts_revision(&rows),"items":project(&json!(rows),"id name content")}))
}
pub(super) fn script_text(app: AppHandle, args: &Value) -> Result<String, String> {
    let rows = db::list_script_library(app)?;
    check_revision(args, &scripts_revision(&rows))?;
    rows.into_iter()
        .find(|v| args["id"] == v.id)
        .map(|v| v.content)
        .ok_or_else(|| "脚本不存在".into())
}
fn scripts(app: AppHandle, a: Action, args: &Value) -> Result<Value, String> {
    let before = db::list_script_library(app.clone())?;
    let revision = scripts_revision(&before);
    if a.name == "script.list" {
        return Ok(
            json!({"revision":revision,"items":project(&json!(before),"id name sortOrder updatedAt")}),
        );
    }
    let mut rows = before.clone();
    let now = current_timestamp()?;
    let mut id = string(args, "id");
    if a.name == "script.save" && id.is_empty() {
        id = Uuid::new_v4().to_string();
        rows.push(ScriptLibraryItem {
            id: id.clone(),
            name: string(args, "name"),
            content: string(args, "content"),
            description: string(args, "description"),
            sort_order: rows
                .iter()
                .map(|r| r.sort_order)
                .max()
                .unwrap_or(0)
                .saturating_add(1),
            created_at: now,
            updated_at: now,
        });
    } else {
        check_revision(args, &revision)?;
        if a.name == "script.order" {
            let ids: Vec<String> = parse(args["ids"].clone())?;
            if ids.len() != rows.len() {
                return Err("脚本列表变化".into());
            }
            for item in &mut rows {
                item.sort_order = ids
                    .iter()
                    .position(|x| x == &item.id)
                    .ok_or("脚本列表变化")? as u64;
                item.updated_at = now;
            }
            rows.sort_by_key(|r| r.sort_order);
        } else {
            let i = rows.iter().position(|r| r.id == id).ok_or("脚本不存在")?;
            match a.name {
                "script.delete" => {
                    rows.remove(i);
                }
                "script.save" => {
                    rows[i].name = string(args, "name");
                    rows[i].content = string(args, "content");
                    if args.get("description").is_some() {
                        rows[i].description = string(args, "description")
                    }
                    rows[i].updated_at = now;
                }
                _ => return Err("未知脚本操作".into()),
            }
        }
    }
    db::save_script_library(app.clone(), rows, Some(before))?;
    Ok(json!({"id":id,"revision":scripts_revision(&db::list_script_library(app)?)}))
}

fn connection_info(c: &SavedConnection) -> Value {
    let mut row = json!({"id":c.id,"name":c.name,"username":c.username,"host":c.host,"port":c.port,"groups":c.groups.names().collect::<Vec<_>>(),"updatedAt":c.updated_at});
    row["revision"] = json!(digest(&row));
    row
}
// Existing export commands intentionally support replacing files in the UI.
// Keep their profile checks, but publish management exports under a new name only.
pub(super) fn export_new(
    path: &Path,
    export: impl FnOnce(std::path::PathBuf) -> Result<(), String>,
) -> Result<(), String> {
    if !path.is_absolute()
        || path.file_name().is_none()
        || path.try_exists().map_err(|e| e.to_string())?
    {
        return Err("请指定不存在的本机绝对路径".into());
    }
    let temp = path.with_file_name(format!(".starssh-export-{}.tmp", Uuid::new_v4()));
    export(temp.clone())?;
    let result = std::fs::hard_link(&temp, path);
    std::fs::remove_file(temp).map_err(|e| e.to_string())?;
    result.map_err(|e| e.to_string())
}

#[test]
fn a_racing_export_never_overwrites_the_destination() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("export");
    assert!(export_new(&path, |tmp| {
        std::fs::write(tmp, "new").unwrap();
        std::fs::write(&path, "old").unwrap();
        Ok(())
    })
    .is_err());
    assert_eq!(std::fs::read_to_string(path).unwrap(), "old");
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
}
fn file_path(local: &Value, export: bool) -> Result<std::path::PathBuf, String> {
    let path = std::path::PathBuf::from(string(local, "localPath"));
    if !path.is_absolute() {
        return Err("请提供本机绝对路径".into());
    }
    if export && path.try_exists().map_err(|e| e.to_string())? {
        return Err("目标已存在".into());
    }
    Ok(path)
}
fn group_order(args: &Value) -> Result<(Vec<String>, Vec<String>), String> {
    let groups: Vec<String> = parse(args["groups"].clone())?;
    let old: Vec<String> = parse(args["expected"].clone())?;
    let names: std::collections::HashSet<_> = groups.iter().collect();
    if names.len() != groups.len()
        || !groups.iter().any(String::is_empty)
        || groups
            .iter()
            .any(|g| g.trim() != *g || g.chars().any(char::is_control))
        || old.iter().any(|g| !names.contains(g))
    {
        return Err("不能重复或移除分组，删除请使用 group.delete".into());
    }
    Ok((groups, old))
}

#[test]
fn group_order_cannot_remove_an_authorized_group() {
    for rows in [json!([""]), json!(["", "a", "a"]), json!(["a"])] {
        assert!(group_order(&json!({"expected":["","a"],"groups":rows})).is_err())
    }
    assert!(group_order(&json!({"expected":["","a"],"groups":["a","","b"]})).is_ok());
}

fn connections(app: AppHandle, a: Action, args: &Value, local: &Value) -> Result<Value, String> {
    let id = string(args, "id");
    match a.name {
        "connection.list" => {
            return Ok(Value::Array(
                db::list_saved_connections(app)?
                    .iter()
                    .map(connection_info)
                    .collect(),
            ))
        }
        "connection.create" => {
            let key = args["authType"] == "privateKey";
            let mut v = args.clone();
            if key {
                v["privateKey"] =
                    json!(db::read_private_key_file(string(local, "privateKeyPath"))?);
                v["privateKeyPassphrase"] = local["passphrase"].clone();
                v["password"] = json!("");
            } else {
                v["password"] = json!(string(local, "password"));
                v["privateKey"] = json!("");
            }
            v["notes"] = json!("");
            v["installStarSshHelper"] = json!(false);
            v["autoLoadFileManager"] = json!(true);
            v["enableX11Forwarding"] = json!(false);
            v["x11Display"] = json!("localhost:0");
            return Ok(connection_info(&db::save_connection(app, parse(v)?, None)?));
        }
        "connection.edit" | "connection.delete" => {
            let old = db::get_saved_connection(app.clone(), id.clone())?;
            check_revision(args, &string(&connection_info(&old), "revision"))?;
            if a.name == "connection.delete" {
                db::delete_saved_connection(app, id)?
            } else {
                let mut v = value(&old)?;
                v["groups"] = json!(old.groups.names().collect::<Vec<_>>());
                for field in ["name", "groups", "notes"] {
                    if let Some(n) = args.get(field) {
                        v[field] = n.clone()
                    }
                }
                return Ok(connection_info(&db::save_connection(
                    app,
                    parse(v)?,
                    Some(old),
                )?));
            }
        }
        "connection.import" => {
            return Ok(connection_info(&db::import_saved_connection(
                app,
                file_path(local, false)?,
            )?))
        }
        "connection.export" => export_new(&file_path(local, true)?, |path| {
            db::export_saved_connection(app, id, path)
        })?,
        "connection.move" => {
            db::move_saved_connection(app, id, parse(args["target"].clone())?)?;
        }
        "group.list" => return value(db::list_custom_groups(app)?),
        "group.save" => {
            let (groups, old) = group_order(args)?;
            db::save_custom_groups(app, groups, Some(old))?;
        }
        "group.rename" => {
            db::rename_connection_group(app, string(args, "oldName"), string(args, "newName"))?;
        }
        "group.delete" => db::delete_custom_group(app, string(args, "group"))?,
        _ => return Err("未知连接操作".into()),
    }
    Ok(json!({"completed":true}))
}
pub(super) async fn execute(
    t: &Grant,
    a: Action,
    args: &Value,
    app: Option<AppHandle>,
    job: Option<&Entry>,
) -> Result<Value, String> {
    if a.name == "desktop.version" {
        return Ok(json!({"version":env!("CARGO_PKG_VERSION")}));
    }
    let app = app.ok_or("请打开桌面")?;
    if config_sync::ensure_configuration_dir(&app)? != t.dir {
        return Err("配置身份变化".into());
    }
    let local = local_fields(job);
    match module(a.name) {
        "script" => return scripts(app, a, args),
        "connection" | "group" => return connections(app, a, args, &local),
        _ => {}
    }
    match a.name {
        "key.list" => return value(ssh::ssh_management_local_keys(app).await?),
        "key.generate" => {
            return value(
                ssh::ssh_management_generate_key(
                    app,
                    string(args, "name"),
                    string(&local, "passphrase"),
                )
                .await?,
            )
        }
        "key.export" => ssh::ssh_management_export_key(
            app,
            parse(args["id"].clone())?,
            file_path(&local, true)?,
            args["public"] == true,
        )?,
        "key.delete" => ssh::ssh_management_delete_key(app, parse(args["id"].clone())?)?,
        "sync.status" => {
            let v = config_sync::sync_status_for(app, Some(&|| t.verify(a))).await?;
            return Ok(
                json!({"loggedIn":v.is_object(),"status":project(&v,"mfa revision lastSync pending"),"conflicts":project(&v["conflicts"],"id name")}),
            );
        }
        "sync.history" | "sync.run" | "sync.restore" | "sync.inspect" | "sync.resolve" => {
            let v = config_sync::sync_action_for(
                app,
                verb(a.name).into(),
                args.clone(),
                Some(&|| t.verify(a)),
            )
            .await?;
            if a.name == "sync.history" {
                return Ok(project(&v, "revision stamp"));
            }
            if a.name == "sync.inspect" {
                return Ok(project(&v, "version"));
            }
        }
        "preferences.get" => return value(prefs::get_app_preferences(app.state())),
        "preferences.set" => {
            return value(prefs::save_app_preferences(
                app.clone(),
                app.state(),
                parse(json!({(string(args,"name")):args["enabled"]}))?,
            )?)
        }
        "desktop.update" => {
            return value(
                update::check_app_update(
                    app.clone(),
                    app.state(),
                    false,
                    String::new(),
                    progress(t, job),
                )
                .await?,
            )
        }
        "desktop.install" | "desktop.open" | "desktop.exit" => {
            // The webview owns unsaved editors, the transfer queue and the exit dialog.
            if a.name == "desktop.install" {
                update::require_ready(app.state(), &string(args, "version"))?;
            }
            let window = app.get_webview_window("main").ok_or("请打开桌面端")?;
            if a.name == "desktop.open" && window.is_minimized().unwrap_or(false) {
                let _ = window.unminimize();
            }
            window
                .emit(
                    "management-desktop",
                    json!({"action":a.name,"section":args["section"],"version":args["version"]}),
                )
                .map_err(|e| e.to_string())?;
            let _ = window.set_focus();
            return Ok(
                json!({"next":"已发送到桌面。请用户在 StarSSH 中继续，不能据此判定操作已完成。"}),
            );
        }
        _ => return Err("未知本机操作".into()),
    }
    Ok(json!({"completed":true}))
}
