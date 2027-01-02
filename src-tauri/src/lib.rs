mod ai_ssh;
mod app_store;
mod app_update;
mod clusters;
mod conditional_write;
mod config_sync;
mod connection_file;
mod connection_groups;
mod cron;
mod docker;
mod file_replace;
mod helper_transfer;
mod host_keys;
mod keyboard_interactive;
mod local_files;
mod local_ipc;
mod management;
mod mcp_notification;
mod mcp_server;
mod mcp_ssh_gateway;
mod models;
mod os_file_clipboard;
mod paths;
mod port_forward;
mod preferences;
mod programs;
mod pure_ssh;
mod remote_data;
mod remote_files;
mod saved_connections;
mod session;
mod sftp_files;
mod site_certs;
mod ssh_management;
mod ssh_pool;
mod ssh_service;
mod ssh_totp;
mod tmux;
mod x11;

use ai_ssh::{
    create_ai_connection_id, create_ai_group_id, delete_ai_connection_id, get_ai_mcp_config,
    list_ai_connection_ids, set_ai_connection_id_enabled,
};
use cron::{cron_list, cron_save_file, cron_save_user, cron_status};
use docker::{
    docker_compose_control, docker_compose_list, docker_compose_logs, docker_compose_ps,
    docker_container_control, docker_container_delete, docker_container_inspect,
    docker_container_list, docker_container_logs, docker_container_run, docker_dashboard,
    docker_engine_apply, docker_engine_status, docker_engine_versions, docker_image_delete,
    docker_image_list, docker_image_prune, docker_image_pull_start, docker_image_pull_stop,
    docker_log_stream_start, docker_log_stream_stop, docker_network_connect, docker_network_create,
    docker_network_delete, docker_network_disconnect, docker_network_inspect, docker_network_list,
    docker_prune, docker_system_df, docker_volume_create, docker_volume_delete,
    docker_volume_inspect, docker_volume_list, DockerStreamState,
};
use helper_transfer::{
    get_star_ssh_overview, get_star_ssh_process_list, install_star_ssh_helper,
    kill_star_ssh_process, list_remote_environment,
};
use keyboard_interactive::{list_keyboard_interactive_requests, respond_keyboard_interactive};
use local_files::{local_file_list, local_file_walk};
use os_file_clipboard::copy_remote_files_to_os_clipboard;
use port_forward::rules::{
    create_ssh_port_forward, delete_ssh_port_forward, list_ssh_port_forwards,
    set_ssh_port_forward_enabled,
};
use preferences::{get_app_preferences, save_app_preferences, PreferencesState};
use remote_data::{get_remote_data_dir, set_remote_data_dir};
use remote_files::{
    file_chmod, file_copy, file_create, file_delete, file_download, file_list, file_open_text,
    file_permissions, file_probe_text, file_read, file_rename, file_transfer_cancel, file_upload,
    file_write, FileTransferState,
};
use saved_connections::{
    delete_custom_group, delete_saved_connection, export_saved_connection, import_saved_connection,
    list_custom_groups, list_recent_connection_metadata, list_saved_connections,
    list_script_library, mark_recent_connection, move_saved_connection, read_private_key_file,
    rename_connection_group, save_connection, save_custom_groups, save_script_library,
};
use session::{ssh_cancel_connect, ssh_connect, ssh_disconnect, ssh_resize, ssh_write, SshState};
use site_certs::{
    ca::{
        site_certs_ca_export_cert, site_certs_ca_generate, site_certs_ca_import,
        site_certs_ca_list, site_certs_trust_check, site_certs_trust_install,
    },
    certificates::{
        site_certs_accounts, site_certs_cert_auto_renew_save, site_certs_cert_delete_record,
        site_certs_cert_delete_remote, site_certs_cert_external_save, site_certs_cert_issue,
        site_certs_cert_issue_public_direct, site_certs_cert_list, site_certs_cert_remote_status,
        site_certs_cloudflare_token_verify,
    },
    nginx::{
        site_certs_nginx_control, site_certs_nginx_status, site_certs_nginx_upstream_delete,
        site_certs_nginx_upstream_list, site_certs_nginx_upstream_save,
    },
    nginx_sources::site_certs_nginx_versions,
    progress::{site_certs_issue_cancel, CertIssueState},
    websites::{
        site_certs_website_backend_probe, site_certs_website_config_reset,
        site_certs_website_delete, site_certs_website_docker_ports, site_certs_website_list,
        site_certs_website_repair_certificate, site_certs_website_save,
    },
};
use ssh_management::{
    ssh_management_authorized_keys, ssh_management_connection_key, ssh_management_delete_key,
    ssh_management_enable_public_key, ssh_management_export_key, ssh_management_generate_key,
    ssh_management_install_key, ssh_management_local_keys, ssh_management_login_policy,
    ssh_management_revoke_key, ssh_management_scan_login_rules, ssh_management_set_password_policy,
    ssh_management_verify_key,
};
use tauri::{ipc::Invoke, Listener, Manager};
use tmux::{
    tmux_list, tmux_session_create, tmux_window_create, tmux_window_kill, tmux_window_rename,
    tmux_window_select,
};

#[tauri::command]
fn force_exit_app(app: tauri::AppHandle) {
    app.exit(0);
}

// Plugin capabilities do not restrict commands registered by the application.
fn main_window_commands<R: tauri::Runtime>(
    handler: impl Fn(Invoke<R>) -> bool,
) -> impl Fn(Invoke<R>) -> bool {
    move |invoke| invoke.message.webview_ref().label() == "main" && handler(invoke)
}

fn show_when_ready(window: tauri::WebviewWindow) {
    let (ready, received) = tokio::sync::oneshot::channel::<tauri::window::Color>();
    let listener = window.once("workbench-ready", move |event| {
        if let Ok(color) = serde_json::from_str(event.payload()) {
            let _ = ready.send(color);
        }
    });
    tauri::async_runtime::spawn(async move {
        // A failed or slow WebView must not leave an invisible app running forever.
        let timeout = std::time::Duration::from_secs(5);
        if let Ok(Ok(color)) = tokio::time::timeout(timeout, received).await {
            if let Err(error) = window.set_background_color(Some(color)) {
                eprintln!("Could not set the startup background: {error}");
            }
        }
        window.unlisten(listener);
        if let Err(error) = window.show() {
            eprintln!("Could not show the main window: {error}");
        }
    });
}

#[cfg(debug_assertions)]
#[tauri::command]
fn open_devtools(app: tauri::AppHandle) {
    let window = app
        .get_webview_window("main")
        .or_else(|| app.webview_windows().into_values().next());
    if let Some(window) = window {
        window.open_devtools();
    }
}

pub fn run_mcp_server(data_dir: std::path::PathBuf) -> Result<(), String> {
    tokio::runtime::Runtime::new()
        .map_err(|error| format!("Could not start MCP runtime: {error}"))?
        .block_on(mcp_server::serve(data_dir))
}

pub fn run_ssh_service(data_dir: std::path::PathBuf) -> Result<(), String> {
    tokio::runtime::Runtime::new()
        .map_err(|error| format!("Could not start SSH service runtime: {error}"))?
        .block_on(ssh_service::serve(data_dir))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .manage(app_update::UpdateState::default())
        .manage(SshState::default())
        .manage(DockerStreamState::default())
        .manage(FileTransferState::default())
        .manage(CertIssueState::default())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init());
    #[cfg(any(windows, target_os = "linux"))]
    let builder = builder.plugin(tauri_plugin_notification::init());

    builder
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                show_when_ready(window);
            }
            let data_dir = paths::ensure_data_dir(app.handle()).map_err(std::io::Error::other)?;
            if let Err(error) = config_sync::recover_on_start(&data_dir) {
                eprintln!("Could not recover configuration sync: {error}");
            }
            app.manage(PreferencesState::in_config_dir(
                &app.path().app_config_dir()?,
            ));
            keyboard_interactive::initialize(app.handle().clone(), &data_dir)
                .map_err(std::io::Error::other)?;
            management::watch(app.handle().clone(), data_dir.clone());
            ssh_service::set_desktop_data_dir(data_dir).map_err(std::io::Error::other)?;
            Ok(())
        })
        .invoke_handler(main_window_commands(tauri::generate_handler![
            app_update::check_app_update,
            app_update::install_app_update,
            get_app_preferences,
            save_app_preferences,
            list_keyboard_interactive_requests,
            respond_keyboard_interactive,
            ssh_totp::validate_ssh_totp,
            get_ai_mcp_config,
            mcp_notification::notify_mcp_approval,
            management::set_ai_management,
            management::local_id::get_local_mcp_id,
            management::local_id::set_local_mcp_id,
            management::management_script_choices,
            management::management_tasks,
            management::management_options,
            management::management_review,
            list_ai_connection_ids,
            create_ai_connection_id,
            create_ai_group_id,
            set_ai_connection_id_enabled,
            delete_ai_connection_id,
            ssh_connect,
            ssh_service::ssh_pool_status,
            ssh_cancel_connect,
            ssh_write,
            ssh_resize,
            ssh_disconnect,
            list_ssh_port_forwards,
            create_ssh_port_forward,
            set_ssh_port_forward_enabled,
            delete_ssh_port_forward,
            install_star_ssh_helper,
            get_star_ssh_overview,
            get_star_ssh_process_list,
            programs::programs_action,
            clusters::cluster_action,
            app_store::app_store_catalog,
            app_store::app_store_action,
            app_store::compose::app_store_compose,
            app_store::install::app_store_install,
            kill_star_ssh_process,
            list_remote_environment,
            docker_container_list,
            docker_container_inspect,
            docker_container_logs,
            docker_container_control,
            docker_container_delete,
            docker_container_run,
            docker_dashboard,
            docker_engine_status,
            docker_engine_versions,
            docker_engine_apply,
            docker_image_list,
            docker_image_pull_start,
            docker_image_pull_stop,
            docker_image_delete,
            docker_image_prune,
            docker_compose_list,
            docker_compose_control,
            docker_compose_logs,
            docker_compose_ps,
            docker_system_df,
            docker_prune,
            docker_network_list,
            docker_network_inspect,
            docker_network_create,
            docker_network_delete,
            docker_network_connect,
            docker_network_disconnect,
            docker_volume_list,
            docker_volume_inspect,
            docker_volume_create,
            docker_volume_delete,
            docker_log_stream_start,
            docker_log_stream_stop,
            site_certs_nginx_status,
            site_certs_nginx_versions,
            site_certs_nginx_control,
            site_certs_nginx_upstream_list,
            site_certs_nginx_upstream_save,
            site_certs_nginx_upstream_delete,
            site_certs_ca_list,
            site_certs_ca_generate,
            site_certs_ca_export_cert,
            site_certs_ca_import,
            site_certs_cert_issue,
            site_certs_cert_issue_public_direct,
            site_certs_accounts,
            site_certs_issue_cancel,
            site_certs_cert_external_save,
            site_certs_cert_list,
            site_certs_cert_auto_renew_save,
            site_certs_cloudflare_token_verify,
            site_certs_cert_delete_record,
            site_certs_cert_remote_status,
            site_certs_cert_delete_remote,
            site_certs_website_list,
            site_certs_website_save,
            site_certs_website_repair_certificate,
            site_certs_website_backend_probe,
            site_certs_website_docker_ports,
            site_certs_website_delete,
            site_certs_website_config_reset,
            site_certs_trust_install,
            site_certs_trust_check,
            tmux_list,
            tmux_session_create,
            tmux_window_create,
            tmux_window_kill,
            tmux_window_rename,
            tmux_window_select,
            cron_status,
            cron_list,
            cron_save_user,
            cron_save_file,
            ssh_management_authorized_keys,
            ssh_management_connection_key,
            ssh_management_delete_key,
            ssh_management_enable_public_key,
            ssh_management_export_key,
            ssh_management_generate_key,
            ssh_management_install_key,
            ssh_management_local_keys,
            ssh_management_login_policy,
            ssh_management_revoke_key,
            ssh_management_scan_login_rules,
            ssh_management_set_password_policy,
            ssh_management_verify_key,
            get_remote_data_dir,
            set_remote_data_dir,
            list_saved_connections,
            saved_connections::get_saved_connection,
            saved_connections::connection_group_catalog,
            save_connection,
            import_saved_connection,
            delete_saved_connection,
            move_saved_connection,
            list_recent_connection_metadata,
            mark_recent_connection,
            config_sync::sync_authenticate,
            config_sync::sync_action,
            config_sync::sync_status,
            list_custom_groups,
            save_custom_groups,
            delete_custom_group,
            rename_connection_group,
            list_script_library,
            save_script_library,
            read_private_key_file,
            export_saved_connection,
            local_file_list,
            local_file_walk,
            file_list,
            file_open_text,
            file_probe_text,
            file_read,
            file_write,
            file_create,
            file_copy,
            file_rename,
            file_permissions,
            file_chmod,
            file_delete,
            file_download,
            file_upload,
            file_transfer_cancel,
            copy_remote_files_to_os_clipboard,
            #[cfg(debug_assertions)]
            open_devtools,
            force_exit_app
        ]))
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::main_window_commands;
    use tauri::{ipc::CallbackFn, test, webview::InvokeRequest, WebviewWindowBuilder};

    #[test]
    fn only_main_can_invoke_app_commands() {
        let app = test::mock_builder()
            .invoke_handler(main_window_commands(|invoke| {
                invoke.resolver.resolve(());
                true
            }))
            .build(test::mock_context(test::noop_assets()))
            .unwrap();
        for label in ["main", "preferences", "unknown"] {
            let window = WebviewWindowBuilder::new(&app, label, Default::default())
                .build()
                .unwrap();
            let request = InvokeRequest {
                cmd: "save_app_preferences".into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: if cfg!(any(windows, target_os = "android")) {
                    "http://tauri.localhost"
                } else {
                    "tauri://localhost"
                }
                .parse()
                .unwrap(),
                body: Default::default(),
                headers: Default::default(),
                invoke_key: test::INVOKE_KEY.to_string(),
            };
            assert_eq!(
                test::get_ipc_response(&window, request).is_ok(),
                label == "main"
            );
        }
    }
}
