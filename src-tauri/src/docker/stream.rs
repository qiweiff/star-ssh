use crate::{
    models::ConnectionConfig,
    pure_ssh::{connect_cached, invalidate_cached_session_if_closed, SshConnectionParams},
};
use russh::ChannelMsg;
use serde::Serialize;
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;

#[derive(Default)]
pub(crate) struct DockerStreamState {
    next_id: AtomicU64,
    streams: Mutex<HashMap<String, oneshot::Sender<()>>>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StreamEvent<'a> {
    stream_id: &'a str,
    kind: &'static str,
    data: &'a str,
}

impl DockerStreamState {
    pub(super) fn start(
        &self,
        app: AppHandle,
        connection: &ConnectionConfig,
        command: String,
        topic: &'static str,
    ) -> Result<String, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed).to_string();
        let (cancel, cancelled) = oneshot::channel();
        self.streams
            .lock()
            .map_err(|_| "Docker stream state is unavailable")?
            .insert(id.clone(), cancel);
        let params = SshConnectionParams::from(connection);
        let stream_id = id.clone();
        tauri::async_runtime::spawn(async move {
            let emit = |kind, data: &str| {
                let _ = app.emit(
                    topic,
                    StreamEvent {
                        stream_id: &stream_id,
                        kind,
                        data,
                    },
                );
            };
            if let Err(error) =
                run_stream(params, command, cancelled, |data| emit("data", data)).await
            {
                emit("error", &error);
            }
            emit("closed", "");
            if let Ok(mut streams) = app.state::<DockerStreamState>().streams.lock() {
                streams.remove(&stream_id);
            };
        });
        Ok(id)
    }

    pub(super) fn cancel(&self, id: &str) {
        if let Ok(mut streams) = self.streams.lock() {
            if let Some(cancel) = streams.remove(id) {
                let _ = cancel.send(());
            }
        }
    }
}

async fn run_stream(
    params: SshConnectionParams,
    command: String,
    mut cancelled: oneshot::Receiver<()>,
    emit: impl Fn(&str),
) -> Result<(), String> {
    let session = tokio::select! {
        _ = &mut cancelled => return Ok(()),
        session = connect_cached(&params) => session?,
    };
    let mut channel = match session.channel_open_session().await {
        Ok(channel) => channel,
        Err(error) => {
            invalidate_cached_session_if_closed(&params, &session).await;
            return Err(format!("Could not open SSH exec channel: {error}"));
        }
    };
    tokio::select! {
        biased;
        _ = &mut cancelled => { let _ = channel.close().await; return Ok(()); }
        result = channel.exec(true, command.as_bytes()) => {
            result.map_err(|error| format!("Could not execute Docker log command: {error}"))?;
        }
    }
    loop {
        tokio::select! {
            _ = &mut cancelled => { let _ = channel.close().await; return Ok(()); }
            message = channel.wait() => match message {
                Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => emit(&String::from_utf8_lossy(&data)),
                Some(ChannelMsg::ExitStatus { exit_status }) if exit_status != 0 => {
                    return Err(format!("Docker log command exited with status {exit_status}"));
                }
                Some(ChannelMsg::Close) | None => return Ok(()),
                // EOF ends output. The peer may still send the process exit status.
                _ => {}
            }
        }
    }
}
