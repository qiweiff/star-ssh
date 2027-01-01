use crate::{
    log,
    protocol::{Error, Request, Result, MALFORMED},
    store::{
        Operation::{self, *},
        Store,
    },
};
use axum::{
    body::{to_bytes, Body},
    extract::{ConnectInfo, MatchedPath},
    http::{header, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde_json::{json, Value};
use std::{
    net::{IpAddr, SocketAddr},
    sync::Arc,
    time::Duration,
};
use tokio::sync::{mpsc, oneshot, Semaphore};

struct Job {
    op: Operation,
    ip: IpAddr,
    access: Option<String>,
    data: Request,
    reply: oneshot::Sender<Result>,
}

fn success(data: Value) -> Response {
    let mut body = json!({"status":200});
    body["data"] = data;
    Json(body).into_response()
}

fn response(result: Result) -> Response {
    let (code, msg) = match result {
        Ok(data) => return success(data),
        Err(Error::Client(code, msg)) => (code, msg),
        Err(Error::Internal(err)) => {
            log(&format!("sync transaction failed: {err}"));
            (500, "同步服务暂时不可用")
        }
    };
    // v3 uses HTTP 200 with a JSON status except for authentication errors.
    let status = match code {
        401 => StatusCode::UNAUTHORIZED,
        403 => StatusCode::FORBIDDEN,
        _ => StatusCode::OK,
    };
    (status, Json(json!({"status":code,"errmessage":msg}))).into_response()
}

async fn headers(req: axum::extract::Request, next: Next) -> Response {
    let method = req.method().clone();
    let path = req
        .extensions()
        .get::<MatchedPath>()
        .map(|p| p.as_str().to_owned())
        .unwrap_or_default();
    let mut res = if method == Method::OPTIONS {
        StatusCode::NO_CONTENT.into_response()
    } else {
        next.run(req).await
    };
    let h = res.headers_mut();
    h.insert("x-content-type-options", "nosniff".parse().unwrap());
    h.insert("x-frame-options", "DENY".parse().unwrap());
    h.insert("access-control-allow-origin", "*".parse().unwrap());
    h.insert(
        "access-control-allow-headers",
        "Authorization, Content-Type".parse().unwrap(),
    );
    h.insert(
        "access-control-allow-methods",
        "GET, POST, OPTIONS".parse().unwrap(),
    );
    if path.starts_with("/v3/") {
        h.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    }
    log(&format!("{method} {path} {}", res.status().as_u16()));
    res
}

async fn legacy() -> impl IntoResponse {
    (
        StatusCode::UPGRADE_REQUIRED,
        Json(json!({"status":426,"errmessage":"请将 StarSSH 桌面端升级到 v0.2.0 或更新版本"})),
    )
}

pub fn routes(mut store: Store) -> Router {
    // One SQLite connection owns both ticket use and transaction ordering.
    // Do not block the network runtime on synchronous SQLite operations.
    let (tx, mut rx) = mpsc::channel::<Job>(64);
    std::thread::spawn(move || {
        while let Some(job) = rx.blocking_recv() {
            if job.reply.is_closed() {
                continue;
            }
            let result = store.handle(job.op, job.ip, job.access.as_deref(), job.data, || {
                job.reply.is_closed()
            });
            let _ = job.reply.send(result);
        }
    });
    let mut app = Router::new()
        .route("/health", get(|| async { success(json!({"ok":true})) }))
        .route("/v2", post(legacy))
        .route("/v2/", post(legacy))
        .route("/v2/{*path}", post(legacy));
    let uploads = Arc::new(Semaphore::new(2));
    for (path, op) in [
        ("/v3/register/start", RegisterStart),
        ("/v3/register/finish", RegisterFinish),
        ("/v3/login/start", LoginStart),
        ("/v3/login/finish", LoginFinish),
        ("/v3/refresh", Refresh),
        ("/v3/logout", Logout),
        ("/v3/factor/setup", FactorSetup),
        ("/v3/factor/enable", FactorEnable),
        ("/v3/factor/disable", FactorDisable),
        ("/v3/password/start", PasswordStart),
        ("/v3/password/finish", PasswordFinish),
        ("/v3/pull", Pull),
        ("/v3/push", Push),
        ("/v3/history", History),
        ("/v3/version", Version),
    ] {
        let tx = tx.clone();
        let uploads = uploads.clone();
        app =
            app.route(
                path,
                post(
                    move |ConnectInfo(remote): ConnectInfo<SocketAddr>,
                          req: axum::extract::Request| async move {
                        response(execute(&tx, &uploads, op, remote.ip().to_canonical(), req).await)
                    },
                ),
            );
    }
    app.layer(middleware::from_fn(headers))
}

async fn execute(
    tx: &mpsc::Sender<Job>,
    uploads: &Semaphore,
    op: Operation,
    ip: IpAddr,
    req: axum::extract::Request<Body>,
) -> Result {
    let (_permit, limit, deadline) = if matches!(op, Push) {
        let permit = tokio::time::timeout(Duration::from_secs(15), uploads.acquire())
            .await
            .map_err(|_| Error::Client(429, "同步请求过多，请稍后重试"))?
            .map_err(|_| anyhow::anyhow!("upload queue closed"))?;
        (Some(permit), 64 << 20, Duration::from_secs(120))
    } else {
        (None, 64 << 10, Duration::from_secs(30))
    };
    let (head, body) = req.into_parts();
    let access = head
        .headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(str::to_owned);
    let bytes = tokio::time::timeout(deadline, to_bytes(body, limit))
        .await
        .map_err(|_| Error::Client(400, "请求读取超时，请重试"))?
        .map_err(|_| MALFORMED)?;
    let data = serde_json::from_slice(&bytes).map_err(|_| MALFORMED)?;
    drop(bytes);
    let (reply, rx) = oneshot::channel();
    tx.send(Job {
        op,
        ip,
        access,
        data,
        reply,
    })
    .await
    .map_err(|_| anyhow::anyhow!("sync worker stopped"))?;
    rx.await
        .map_err(|_| anyhow::anyhow!("sync worker unavailable"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test(start_paused = true)]
    async fn stalled_uploads_and_queued_requests_time_out() {
        let slots = Semaphore::new(1);
        let (tx, _rx) = mpsc::channel(1);
        let ip = IpAddr::from([127, 0, 0, 1]);
        let stalled = || {
            let body =
                Body::from_stream(futures_util::stream::pending::<std::io::Result<Vec<u8>>>());
            execute(&tx, &slots, Push, ip, axum::extract::Request::new(body))
        };
        let (a, b) = tokio::join!(biased;stalled(),stalled());
        assert!(matches!(a, Err(Error::Client(400, _))));
        assert!(matches!(b, Err(Error::Client(429, _))));
        assert_eq!(slots.available_permits(), 1);
    }
}
