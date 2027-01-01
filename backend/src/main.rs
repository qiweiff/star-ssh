mod auth;
mod changes;
mod config;
mod http;
mod keys;
mod protocol;
mod store;

use anyhow::Context;
use std::{
    fs::File,
    io::Write,
    net::SocketAddr,
    sync::{Mutex, OnceLock},
};
use tokio::net::TcpListener;

static LOG_FILE: OnceLock<Mutex<File>> = OnceLock::new();
fn log(message: &str) {
    let line = format!("{} {message}", protocol::now());
    let _ = writeln!(std::io::stdout().lock(), "{line}");
    if let Some(Ok(mut file)) = LOG_FILE.get().map(Mutex::lock) {
        let _ = writeln!(file, "{line}");
    }
}

#[tokio::main(worker_threads = 2)]
async fn main() -> anyhow::Result<()> {
    let config = config::Config::load().context("load config")?;
    if let Some(file) = config::open_log(config.log_dir.as_deref())? {
        let _ = LOG_FILE.set(Mutex::new(file));
    }
    let store = store::Store::open(&config.database, &config.master).context("init sync v3")?;
    let listener = listen(&config.addr).await.context("listen")?;
    log(&format!(
        "star-ssh sync backend listening on {}",
        listener.local_addr()?
    ));
    drop(config);
    axum::serve(
        listener,
        http::routes(store).into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown())
    .await?;
    Ok(())
}

async fn listen(address: &str) -> anyhow::Result<TcpListener> {
    // Go's ":port" accepts both address families when the OS supports it.
    // Never widen an explicit loopback or interface binding.
    let Some(port) = address.strip_prefix(':') else {
        return Ok(TcpListener::bind(address).await?);
    };
    let port = port.parse::<u16>().context("invalid port")?;
    match dual_stack(port) {
        Ok(listener) => Ok(listener),
        Err(_) => Ok(TcpListener::bind((std::net::Ipv4Addr::UNSPECIFIED, port)).await?),
    }
}

fn dual_stack(port: u16) -> std::io::Result<TcpListener> {
    use socket2::{Domain, Socket, Type};
    let socket = Socket::new(Domain::IPV6, Type::STREAM, None)?;
    socket.set_only_v6(false)?;
    #[cfg(unix)]
    socket.set_reuse_address(true)?;
    socket.set_nonblocking(true)?;
    socket.bind(&SocketAddr::from(([0u16; 8], port)).into())?;
    socket.listen(1024)?;
    TcpListener::from_std(socket.into())
}

async fn shutdown() {
    #[cfg(unix)]
    if let Ok(mut sig) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
        tokio::select! {_=sig.recv()=>{},_=tokio::signal::ctrl_c()=>{}}
        return;
    }
    let _ = tokio::signal::ctrl_c().await;
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn explicit_loopback_and_legacy_wildcard_bindings() {
        let local = listen("127.0.0.1:0").await.unwrap();
        assert!(local.local_addr().unwrap().ip().is_loopback());
        let wildcard = listen(":0").await.unwrap();
        let addr = wildcard.local_addr().unwrap();
        assert!(addr.ip().is_unspecified());
        let port = addr.port();
        tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .unwrap();
        if addr.is_ipv6() {
            assert!(!socket2::SockRef::from(&wildcard).only_v6().unwrap());
            // Some Windows network policies block even outbound IPv6 loopback.
            #[cfg(target_os = "linux")]
            tokio::net::TcpStream::connect(("::1", port)).await.unwrap();
        }
    }
}
