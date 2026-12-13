use super::{configuration_dir, crypto::*, read_sealed, save_session};
use crate::paths::current_timestamp;
use opaque_ke::{
    argon2::Argon2, CipherSuite, ClientLogin, ClientRegistration, CredentialResponse,
    RegistrationResponse, Ristretto255, TripleDh,
};
use rand_core::OsRng;
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{path::Path, time::Duration};

struct Suite;
impl CipherSuite for Suite {
    type OprfCs = Ristretto255;
    type KeyExchange = TripleDh<Ristretto255, sha2_10::Sha512>;
    type Ksf = Argon2<'static>;
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Session {
    pub server: String,
    pub user_id: String,
    pub username: String,
    pub token: String,
    refresh: String,
    expires_at: u64,
    pub mfa: bool,
    pub key: String,
}
pub(super) const SESSION: &str = "_sync_v2_session";
pub(super) fn load(root: &Path) -> Result<Session, String> {
    read_sealed(&configuration_dir(root)?, SESSION)?.ok_or_else(|| "请先登录同步账号".into())
}
pub(super) fn url(input: &str) -> Result<String, String> {
    let u = Url::parse(input.trim()).map_err(|_| "请输入有效的同步服务器地址")?;
    let local = matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if !u.username().is_empty()
        || u.password().is_some()
        || u.query().is_some()
        || u.fragment().is_some()
        || !(u.scheme() == "https" || (local && u.scheme() == "http"))
    {
        return Err("同步服务器须使用 HTTPS，本机回环地址可使用 HTTP".into());
    }
    Ok(u.as_str().trim_end_matches('/').to_owned())
}

#[derive(Debug)]
pub(super) struct ApiError {
    pub code: i64,
    pub message: String,
}
impl From<ApiError> for String {
    fn from(e: ApiError) -> String {
        e.message
    }
}
impl From<String> for ApiError {
    fn from(message: String) -> Self {
        Self { code: 0, message }
    }
}

pub(super) struct Api {
    client: Client,
    server: String,
}
impl Api {
    pub fn new(server: &str) -> Result<Self, String> {
        Ok(Self {
            server: url(server)?,
            client: Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(30))
                .build()
                .map_err(|e| e.to_string())?,
        })
    }
    async fn post(&self, path: &str, token: Option<&str>, body: Value) -> Result<Value, ApiError> {
        let mut req = self
            .client
            .post(format!("{}/v3/{}", self.server, path))
            .json(&body);
        if let Some(token) = token {
            req = req.bearer_auth(token)
        }
        let resp = req
            .send()
            .await
            .map_err(|e| format!("无法连接同步服务：{e}"))?;
        let status = resp.status();
        if matches!(status.as_u16(), 404 | 426) {
            return Err(
                "同步服务地址或版本不匹配，请检查服务根地址并将同步服务升级到 v0.2.0 或更新版本"
                    .to_string()
                    .into(),
            );
        }
        let value: Value = resp
            .json()
            .await
            .map_err(|_| format!("同步服务器未返回 v3 响应（HTTP {status}）"))?;
        let code = value["status"].as_i64().unwrap_or(0);
        if !status.is_success() || code != 200 {
            return Err(ApiError {
                code,
                message: value["errmessage"]
                    .as_str()
                    .unwrap_or("同步请求失败")
                    .into(),
            });
        }
        Ok(value["data"].clone())
    }
    pub async fn authed(
        &self,
        root: &Path,
        session: &mut Session,
        path: &str,
        body: Value,
    ) -> Result<Value, ApiError> {
        if current_timestamp()? + 30 >= session.expires_at {
            self.renew(root, session).await?
        }
        let result = self.post(path, Some(&session.token), body.clone()).await;
        if matches!(result, Err(ApiError { code: 401, .. })) {
            self.renew(root, session).await?;
            return self.post(path, Some(&session.token), body).await;
        }
        result
    }
    async fn renew(&self, root: &Path, session: &mut Session) -> Result<(), ApiError> {
        let v = match self
            .post("refresh", None, json!({"refresh":session.refresh}))
            .await
        {
            Err(error) if error.code == 401 => {
                let dir = super::bound_dir(root, session)?;
                std::fs::remove_file(dir.join(SESSION)).map_err(|e| e.to_string())?;
                return Err(error);
            }
            result => result?,
        };
        session.token = field(&v, "token")?.into();
        session.expires_at = v["expiresAt"]
            .as_u64()
            .ok_or_else(|| "会话期限无效".to_string())?;
        save_session(root, session)?;
        Ok(())
    }
    async fn register(
        &self,
        user: &str,
        password: &str,
        key: &[u8],
        access: Option<(&str, &str)>,
    ) -> Result<Value, String> {
        if password.len() < 8 {
            return Err("登录密码至少需要 8 位".into());
        }
        let start = ClientRegistration::<Suite>::start(&mut OsRng, password.as_bytes())
            .map_err(|_| "无法开始注册")?;
        let (prefix, token, grant) = match access {
            Some((token, grant)) => ("password", Some(token), grant),
            None => ("register", None, ""),
        };
        let reply = self
            .post(
                &format!("{prefix}/start"),
                token,
                json!({"username":user,"message":encode(&start.message.serialize()),"grant":grant}),
            )
            .await?;
        let response = RegistrationResponse::deserialize(&decode(field(&reply, "message")?)?)
            .map_err(|_| "服务器注册响应无效")?;
        let result = start
            .state
            .finish(
                &mut OsRng,
                password.as_bytes(),
                response,
                Default::default(),
            )
            .map_err(|_| "注册凭据生成失败")?;
        let wrapped = encrypt(
            &result.export_key[..32],
            &format!("StarSSH/v2/key/{user}"),
            key,
        )?;
        Ok(self.post(&format!("{prefix}/finish"),token,json!({"ticket":reply["ticket"],"message":encode(&result.message.serialize()),"wrappedKey":wrapped})).await?)
    }
    async fn login(
        &self,
        user: &str,
        password: &str,
        code: &str,
        purpose: &str,
    ) -> Result<(Value, Vec<u8>), String> {
        let start = ClientLogin::<Suite>::start(&mut OsRng, password.as_bytes())
            .map_err(|_| "无法开始登录")?;
        let reply = self
            .post(
                "login/start",
                None,
                json!({"username":user,"message":encode(&start.message.serialize())}),
            )
            .await?;
        let response = CredentialResponse::deserialize(&decode(field(&reply, "message")?)?)
            .map_err(|_| "服务器认证响应无效")?;
        let result = start
            .state
            .finish(
                &mut OsRng,
                password.as_bytes(),
                response,
                Default::default(),
            )
            .map_err(|_| "用户名或密码无效")?;
        let data=self.post("login/finish",None,json!({"ticket":reply["ticket"],"message":encode(&result.message.serialize()),"code":code,"purpose":purpose})).await?;
        Ok((data, result.export_key[..32].to_vec()))
    }
    pub async fn authenticate(
        &self,
        user: &str,
        password: &str,
        code: &str,
        register: bool,
    ) -> Result<Option<Session>, String> {
        let user = user.trim().to_ascii_lowercase();
        let (reply, key) = if register {
            let key = random_key()?;
            (self.register(&user, password, &key, None).await?, key)
        } else {
            let (v, export) = self.login(&user, password, code, "login").await?;
            if v["needsCode"] == true {
                return Ok(None);
            }
            let key = decrypt(
                &export,
                &format!("StarSSH/v2/key/{user}"),
                field(&v, "wrappedKey")?,
            )?;
            (v, key)
        };
        Ok(Some(self.session(reply, &key)?))
    }
    fn session(&self, mut reply: Value, key: &[u8]) -> Result<Session, String> {
        reply["server"] = json!(self.server);
        reply["key"] = json!(encode(key));
        serde_json::from_value(reply).map_err(|e| format!("会话格式错误：{e}"))
    }
    pub async fn security(
        &self,
        root: &Path,
        s: &mut Session,
        action: &str,
        p: &Value,
    ) -> Result<Value, String> {
        let arg = |name: &str| p[name].as_str().unwrap_or("");
        if action == "logout" {
            return Ok(self
                .authed(root, s, "logout", json!({"refresh":s.refresh}))
                .await?);
        }
        let response = if action == "enable" {
            self.authed(
                root,
                s,
                "factor/enable",
                json!({"ticket":arg("ticket"),"code":arg("code")}),
            )
            .await?
        } else {
            let (reply, _) = self
                .login(&s.username, arg("password"), arg("code"), "security")
                .await?;
            if reply["needsCode"] == true {
                return Err("请输入验证器动态码或一次性恢复码".into());
            }
            let grant = field(&reply, "grant")?;
            match action {
                "setup" => {
                    return Ok(self
                        .authed(root, s, "factor/setup", json!({"grant":grant}))
                        .await?)
                }
                "disable" => {
                    self.authed(root, s, "factor/disable", json!({"grant":grant}))
                        .await?
                }
                "password" => {
                    if current_timestamp()? + 60 >= s.expires_at {
                        self.renew(root, s).await?
                    }
                    self.register(
                        &s.username,
                        arg("newPassword"),
                        &decode(&s.key)?,
                        Some((&s.token, grant)),
                    )
                    .await?
                }
                _ => return Err("未知账号操作".into()),
            }
        };
        let codes = response["codes"].clone();
        *s = self.session(response, &decode(&s.key)?)?;
        save_session(root, s)?;
        Ok(json!({"codes":codes}))
    }
}
fn field<'a>(v: &'a Value, key: &str) -> Result<&'a str, String> {
    v[key].as_str().ok_or_else(|| format!("同步响应缺少 {key}"))
}
