use crate::{
    ai_ssh::{ai_connection_params, AiConnectionIdRecord, AiSshSessionStatus},
    keyboard_interactive::KeyboardInteractiveContext,
    port_forward::RemoteForwardRoutes,
    pure_ssh::{connect_authenticated, SharedSshSession, SshConnectionParams},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::Path,
    sync::{atomic::AtomicUsize, Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{watch, Mutex as AsyncMutex, OwnedSemaphorePermit, Semaphore};

const DESKTOP_IDLE: Duration = Duration::from_secs(60);
const AI_IDLE: Duration = Duration::from_secs(30 * 60);
const AI_MAX_CHANNELS: usize = 8;

type Entry = Arc<AsyncMutex<Option<Arc<PooledSession>>>>;

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum PoolStatus {
    Disconnected,
    Connecting,
    Connected,
}

#[derive(Default)]
pub(crate) struct SshPool {
    entries: Mutex<HashMap<String, Entry>>,
}

pub(crate) struct PooledSession {
    pub(crate) trusted: crate::host_keys::TrustedHost,
    pub(crate) handle: SharedSshSession,
    pub(crate) retired: watch::Sender<bool>,
    pub(crate) x11_leases: Arc<AtomicUsize>,
    pub(crate) remote_forwards: Arc<RemoteForwardRoutes>,
    activity: Mutex<Activity>,
    ai_slots: Arc<Semaphore>,
}

#[derive(Default)]
struct Activity {
    desktop_until: Option<Instant>,
    ai_until: Option<Instant>,
    ai_channels: usize,
    desktop_channels: usize,
}

impl Activity {
    fn touch(&mut self, from_ai: bool) {
        if from_ai {
            self.ai_until = Some(Instant::now() + AI_IDLE);
        } else {
            self.desktop_until = Some(Instant::now() + DESKTOP_IDLE);
        }
    }

    fn deadline(&self) -> Option<Instant> {
        self.desktop_until.max(self.ai_until)
    }
}

impl PooledSession {
    fn activity(&self) -> std::sync::MutexGuard<'_, Activity> {
        self.activity
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    pub(crate) fn desktop_channel(self: &Arc<Self>) -> Option<DesktopChannelLease> {
        let mut activity = self.activity();
        if *self.retired.borrow() || self.handle.is_closed() {
            return None;
        }
        activity.desktop_channels += 1;
        Some(DesktopChannelLease {
            session: self.clone(),
        })
    }

    fn retire(&self) {
        self.retired.send_replace(true);
        self.ai_slots.close();
    }
}

pub(crate) struct DesktopChannelLease {
    pub(crate) session: Arc<PooledSession>,
}

impl Drop for DesktopChannelLease {
    fn drop(&mut self) {
        let mut activity = self.session.activity();
        activity.desktop_channels -= 1;
        activity.touch(false);
    }
}

pub(crate) struct AiChannelLease {
    pub(crate) session: Arc<PooledSession>,
    _permit: OwnedSemaphorePermit,
}

impl Drop for AiChannelLease {
    fn drop(&mut self) {
        let mut activity = self.session.activity();
        activity.ai_channels -= 1;
        activity.touch(true);
    }
}

impl SshPool {
    fn entries(&self) -> std::sync::MutexGuard<'_, HashMap<String, Entry>> {
        self.entries
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    pub(crate) fn status(&self, key: &str) -> PoolStatus {
        let entries = self.entries();
        let Some(entry) = entries.get(key) else {
            return PoolStatus::Disconnected;
        };
        // connect holds this lock through authentication, including interactive prompts.
        let Ok(current) = entry.try_lock() else {
            return PoolStatus::Connecting;
        };
        if current
            .as_ref()
            .is_some_and(|session| !session.handle.is_closed())
        {
            PoolStatus::Connected
        } else {
            PoolStatus::Disconnected
        }
    }

    pub(crate) async fn connect(
        &self,
        data_dir: &Path,
        params: SshConnectionParams,
        from_ai: bool,
        command: Option<String>,
        attempt_id: Option<String>,
    ) -> Result<Arc<PooledSession>, String> {
        let x11_target = match params.x11_target() {
            Ok(target) => target,
            Err(_) if from_ai => None,
            Err(error) => return Err(error),
        };
        let entry = self
            .entries()
            .entry(params.cache_key())
            .or_default()
            .clone();
        let mut current = entry.lock().await;
        if let Some(session) = current
            .as_ref()
            .filter(|session| !session.handle.is_closed())
        {
            if params.trusted_host(data_dir)?.as_ref() == Some(&session.trusted) {
                session.activity().touch(from_ai);
                return Ok(session.clone());
            }
        }
        if let Some(closed) = current.take() {
            if closed.handle.is_closed() {
                closed.retire();
            }
        }

        let context = KeyboardInteractiveContext {
            data_dir: data_dir.to_path_buf(),
            from_ai,
            command,
            attempt_id,
        };
        let x11_leases = Arc::new(AtomicUsize::new(0));
        let x11 = x11_target.map(|target| (target, x11_leases.clone()));
        let remote_forwards = Arc::<RemoteForwardRoutes>::default();
        let (handle, trusted) =
            connect_authenticated(&params, context, x11, remote_forwards.clone()).await?;
        let handle = Arc::new(handle);
        let session = Arc::new(PooledSession {
            trusted,
            handle,
            retired: watch::channel(false).0,
            x11_leases,
            remote_forwards,
            activity: Mutex::new(Activity::default()),
            ai_slots: Arc::new(Semaphore::new(AI_MAX_CHANNELS)),
        });
        session.activity().touch(from_ai);
        *current = Some(session.clone());
        Ok(session)
    }

    pub(crate) async fn ai_status(
        &self,
        data_dir: &Path,
        id: &str,
        open: bool,
    ) -> Result<AiSshSessionStatus, String> {
        let (access, params) = ai_connection_params(data_dir, id)?;
        let session = if open {
            let key = params.cache_key();
            let session = self.connect(data_dir, params, true, None, None).await?;
            self.check_ai_access(data_dir, id, &key, &session.trusted)?;
            Some(session)
        } else {
            let entry = self.entries().get(&params.cache_key()).cloned();
            let trusted = params.trusted_host(data_dir)?;
            entry
                .and_then(|entry| entry.try_lock().ok().and_then(|current| current.clone()))
                .filter(|session| trusted.as_ref() == Some(&session.trusted))
        };
        Ok(ai_status(access, session.as_ref()))
    }

    pub(crate) async fn ai_channel(
        &self,
        data_dir: &Path,
        id: &str,
        command: Option<String>,
    ) -> Result<AiChannelLease, String> {
        let (_, params) = ai_connection_params(data_dir, id)?;
        let key = params.cache_key();
        let session = self.connect(data_dir, params, true, command, None).await?;
        let permit = session
            .ai_slots
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| "SSH channel queue is closed".to_string())?;
        self.check_ai_access(data_dir, id, &key, &session.trusted)?;
        if session.handle.is_closed() {
            return Err("SSH connection closed while waiting for a channel".to_string());
        }
        session.activity().ai_channels += 1;
        Ok(AiChannelLease {
            session,
            _permit: permit,
        })
    }

    fn check_ai_access(
        &self,
        data_dir: &Path,
        id: &str,
        key: &str,
        trusted: &crate::host_keys::TrustedHost,
    ) -> Result<(), String> {
        let (_, params) = ai_connection_params(data_dir, id)?;
        if params.cache_key() != key || params.trusted_host(data_dir)?.as_ref() != Some(trusted) {
            return Err("AI SSH connection settings changed; reopen the session".to_string());
        }
        Ok(())
    }

    pub(crate) fn reap(&self) -> bool {
        let now = Instant::now();
        let mut entries = self.entries();
        entries.retain(|_, entry| {
            if Arc::strong_count(entry) > 1 {
                return true;
            }
            let mut current = entry.try_lock().expect("SSH entry has no other owners");
            let Some(session) = current.as_ref() else {
                return false;
            };
            let retire = {
                let activity = session.activity();
                let idle = Arc::strong_count(session) == 1
                    && activity.deadline().is_none_or(|deadline| deadline <= now);
                let retire = session.handle.is_closed() || idle;
                if retire {
                    session.retire();
                }
                retire
            };
            if retire {
                current.take();
                return false;
            }
            true
        });
        entries.is_empty()
    }
}

fn ai_status(
    access: AiConnectionIdRecord,
    session: Option<&Arc<PooledSession>>,
) -> AiSshSessionStatus {
    let session = session.filter(|session| !session.handle.is_closed());
    let (active_channels, idle_expires_at) = session.map_or((0, None), |session| {
        let activity = session.activity();
        let expires = if activity.ai_channels == 0
            && activity.desktop_channels == 0
            && Arc::strong_count(session) <= 2
        {
            activity.deadline().and_then(|deadline| {
                let expires =
                    SystemTime::now() + deadline.saturating_duration_since(Instant::now());
                let millis = expires.duration_since(UNIX_EPOCH).ok()?.as_millis();
                u64::try_from(millis).ok()
            })
        } else {
            None
        };
        (activity.ai_channels, expires)
    });
    AiSshSessionStatus {
        id: access.id,
        connection_id: access.connection_id,
        connected: session.is_some(),
        active_channels,
        max_channels: AI_MAX_CHANNELS,
        idle_expires_at,
        message: if session.is_some() {
            "SSH 会话已连接"
        } else {
            "SSH 会话未连接"
        }
        .to_string(),
        gateway: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_stays_connecting_during_authentication_and_does_not_create_entries() {
        let pool = SshPool::default();
        let entry = Entry::default();
        pool.entries().insert("server".into(), entry.clone());
        let authentication = entry.try_lock().unwrap();
        assert_eq!(pool.status("server"), PoolStatus::Connecting);
        assert_eq!(pool.status("other"), PoolStatus::Disconnected);
        drop(authentication);
        assert_eq!(pool.status("server"), PoolStatus::Disconnected);
        assert_eq!(pool.entries().len(), 1);
    }
}
