use anyhow::{bail, ensure, Context, Result};
use reqwest::{
    blocking::{Client, Response},
    header, redirect,
};
use serde_json::{json, Value};
use std::{
    net::{Ipv4Addr, TcpListener},
    path::Path,
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

pub fn field<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value[key]
        .as_str()
        .filter(|v| !v.is_empty())
        .with_context(|| format!("missing {key}"))
}

// Only launch throwaway loopback servers. Never read a real account, dotenv or proxy.
pub struct Server {
    child: Child,
    url: String,
    client: Client,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Server {
    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    pub fn start(exe: &Path, data: &Path) -> Result<Self> {
        Self::start_with_interval(exe, data, Duration::from_millis(50))
    }

    pub fn start_with_interval(exe: &Path, data: &Path, interval: Duration) -> Result<Self> {
        let client = Client::builder()
            .redirect(redirect::Policy::none())
            .no_proxy()
            .timeout(Duration::from_secs(45))
            .build()?;
        let addr = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?.local_addr()?;
        let child = Command::new(exe)
            .current_dir(data)
            .env("STAR_SSH_SYNC_ADDR", addr.to_string())
            .env("STAR_SSH_SYNC_DATA_DIR", data)
            .env_remove("STAR_SSH_SYNC_MASTER_KEY")
            .env_remove("STAR_SSH_SYNC_LOG_DIR")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .context("start isolated server")?;
        let mut server = Self {
            child,
            client,
            url: format!("http://{addr}"),
        };
        let started = Instant::now();
        while started.elapsed() < Duration::from_secs(20) {
            ensure!(
                server.child.try_wait()?.is_none(),
                "server exited before /health"
            );
            let Ok(resp) = server
                .client
                .get(format!("{}/health", server.url))
                .timeout(Duration::from_secs(1))
                .send()
            else {
                thread::sleep(interval);
                continue;
            };
            ensure!(
                resp.status() == 200
                    && resp.json::<Value>()? == json!({"status":200,"data":{"ok":true}}),
                "invalid /health response"
            );
            ensure!(
                data.join("v2_master_key").is_file() && data.join("v2/sync.sqlite").is_file(),
                "expected v2 key and database under isolated data dir"
            );
            return Ok(server);
        }
        bail!("timeout waiting for /health")
    }

    fn request(&self, path: &str, token: &str, body: Vec<u8>) -> Result<Response> {
        let mut req = self
            .client
            .post(format!("{}/v3/{path}", self.url))
            .header(header::CONTENT_TYPE, "application/json")
            .body(body);
        if !token.is_empty() {
            req = req.bearer_auth(token);
        }
        let resp = req.send().with_context(|| format!("POST {path}"))?;
        ensure!(
            resp.headers()
                .get(header::CACHE_CONTROL)
                .is_some_and(|v| v == "no-store"),
            "{path}: expected no-store"
        );
        Ok(resp)
    }

    pub fn raw(&self, path: &str, token: &str, body: Vec<u8>) -> Result<(i64, Value)> {
        let resp = self.request(path, token, body)?;
        let http = resp.status().as_u16();
        let value = resp
            .json::<Value>()
            .with_context(|| format!("{path}: malformed JSON (HTTP {http})"))?;
        let status = value["status"].as_i64().context("missing status")?;
        let expected = match status {
            401 => 401,
            403 => 403,
            _ => 200,
        };
        ensure!(
            http == expected,
            "{path}: HTTP {http} for status {status}, expected HTTP {expected}"
        );
        if status != 200 {
            ensure!(
                field(&value, "errmessage").is_ok() && value.get("data").is_none(),
                "{path}: malformed error reply"
            );
        }
        Ok((status, value))
    }

    pub fn expect(&self, path: &str, token: &str, body: Value, expected: i64) -> Result<Value> {
        let (status, mut value) = self.raw(path, token, serde_json::to_vec(&body)?)?;
        ensure!(
            status == expected,
            "{path}: expected status {expected}, got {status}"
        );
        Ok(value["data"].take())
    }

    pub fn ok(&self, path: &str, token: &str, body: Value) -> Result<Value> {
        self.expect(path, token, body, 200)
    }

    pub fn contract(&self) -> Result<()> {
        let resp = self
            .client
            .request(reqwest::Method::OPTIONS, format!("{}/v3/pull", self.url))
            .send()?;
        ensure!(resp.status() == 204, "CORS preflight failed");
        for (name, expected) in [
            ("access-control-allow-origin", "*"),
            (
                "access-control-allow-headers",
                "Authorization, Content-Type",
            ),
            ("access-control-allow-methods", "GET, POST, OPTIONS"),
            ("x-content-type-options", "nosniff"),
            ("x-frame-options", "DENY"),
        ] {
            ensure!(
                resp.headers().get(name).is_some_and(|v| v == expected),
                "bad {name}"
            );
        }
        let resp = self
            .client
            .post(format!("{}/v2/pull", self.url))
            .json(&json!({}))
            .send()?;
        ensure!(
            resp.status() == 426 && resp.json::<Value>()?["status"] == 426,
            "missing v2 upgrade notice"
        );
        for path in [
            "logout",
            "password/start",
            "password/finish",
            "factor/setup",
            "factor/enable",
            "factor/disable",
            "push",
            "pull",
            "history",
            "version",
        ] {
            self.expect(path, "", json!({}), 401)?;
        }
        self.expect("refresh", "", json!({}), 401)?;
        self.expect(
            "login/start",
            "",
            json!({"username":"qa-user","message":"AQ=="}),
            403,
        )?;
        for name in ["ab", "bad user", "!name", &"a".repeat(129)] {
            self.expect("register/start", "", json!({"username":name}), 400)?;
        }
        for body in [
            b"{".to_vec(),
            br#"{"message":"%%%"}"#.to_vec(),
            br#"{"since":"0"}"#.to_vec(),
        ] {
            ensure!(
                self.raw("pull", "", body)?.0 == 400,
                "invalid request was not rejected"
            );
        }
        let mut body = vec![b' '; 65_534];
        body.extend_from_slice(b"{}");
        ensure!(
            self.raw("pull", "", body.clone())?.0 == 401,
            "64 KiB request rejected"
        );
        body.insert(0, b' ');
        ensure!(
            self.raw("pull", "", body)?.0 == 400,
            "oversized request accepted"
        );
        Ok(())
    }
}
