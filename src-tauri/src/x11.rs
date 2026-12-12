use russh::{client, Channel};
use tokio::{io, net::TcpStream};

#[derive(Clone, Debug)]
pub(crate) struct X11ForwardTarget {
    host: String,
    port: u16,
}

pub(crate) fn parse_x11_display(display: &str) -> Result<X11ForwardTarget, String> {
    let value = display.trim();
    if value.is_empty() {
        return Err("X11 DISPLAY is empty".to_string());
    }

    let (host, display_part) = match value.rsplit_once(':') {
        Some((host, display_part)) => {
            let host = if host.is_empty() { "127.0.0.1" } else { host };
            (host.to_string(), display_part)
        }
        None => ("127.0.0.1".to_string(), value),
    };
    let display_number = display_part
        .split('.')
        .next()
        .unwrap_or(display_part)
        .parse::<u16>()
        .map_err(|_| format!("Invalid X11 DISPLAY: {display}"))?;
    let port = 6000u16
        .checked_add(display_number)
        .ok_or_else(|| format!("Invalid X11 DISPLAY: {display}"))?;

    Ok(X11ForwardTarget { host, port })
}

pub(crate) async fn forward_x11_channel(channel: Channel<client::Msg>, target: X11ForwardTarget) {
    let mut channel_stream = channel.into_stream();
    if let Ok(mut tcp_stream) = TcpStream::connect((target.host.as_str(), target.port)).await {
        let _ = io::copy_bidirectional(&mut channel_stream, &mut tcp_stream).await;
    }
}
