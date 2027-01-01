use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Deserializer};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;

#[derive(Debug)]
pub enum Error {
    Client(u16, &'static str),
    Internal(anyhow::Error),
}

pub type Result<T = Value> = std::result::Result<T, Error>;
pub const UNAUTHORIZED: Error = Error::Client(401, "登录已失效，请重新登录");
pub const INVALID: Error = Error::Client(403, "账号、密码或验证码无效");
pub const EXPIRED: Error = Error::Client(403, "验证已失效，请重新验证");
pub const MALFORMED: Error = Error::Client(400, "请求格式错误或内容过大");
impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        Self::Internal(e.into())
    }
}
impl From<anyhow::Error> for Error {
    fn from(e: anyhow::Error) -> Self {
        Self::Internal(e)
    }
}

#[derive(Default)]
pub struct Blob(pub Vec<u8>);

impl<'de> Deserialize<'de> for Blob {
    fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        use serde::de::Error;
        let Some(mut s) = Option::<String>::deserialize(d)? else {
            return Ok(Self::default());
        };
        if s.contains(['\r', '\n']) {
            s.retain(|c| c != '\r' && c != '\n');
        }
        STANDARD.decode(s).map(Blob).map_err(D::Error::custom)
    }
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Request {
    pub username: String,
    pub message: Blob,
    pub ticket: String,
    pub code: String,
    pub purpose: String,
    pub grant: String,
    pub wrapped_key: Blob,
    pub refresh: String,
    pub since: Option<i64>,
    pub base: Option<i64>,
    pub batch: String,
    pub changes: HashMap<String, Blob>,
    pub revision: Option<i64>,
}

pub fn hash(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

pub fn now() -> i64 {
    std::time::UNIX_EPOCH
        .elapsed()
        .unwrap_or_default()
        .as_secs() as i64
}
