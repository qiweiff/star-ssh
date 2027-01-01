use crate::{field, now, wire::*, Server};
use anyhow::{anyhow, ensure, Context, Result};
use opaque_ke::{
    argon2::Argon2, CipherSuite, ClientLogin, ClientRegistration, CredentialResponse,
    RegistrationResponse, Ristretto255, TripleDh,
};
use rand_core::OsRng;
use serde_json::{json, Value};

// Mirrors the supported desktop client in src-tauri/src/config_sync/account.rs.
struct Suite;
impl CipherSuite for Suite {
    type OprfCs = Ristretto255;
    type KeyExchange = TripleDh<Ristretto255, sha2::Sha512>;
    type Ksf = Argon2<'static>;
}

pub struct User {
    pub name: String,
    pub key: Vec<u8>,
    password: Vec<u8>,
}

pub struct Session {
    pub uid: String,
    pub token: String,
    pub refresh: String,
    pub mfa: bool,
}

impl Session {
    fn from_reply(v: &Value, user: &User) -> Result<Self> {
        ensure!(field(v, "username")? == user.name, "username mismatch");
        check_expiry(v)?;
        let session = Self {
            uid: field(v, "userId")?.into(),
            token: field(v, "token")?.into(),
            refresh: field(v, "refresh")?.into(),
            mfa: v["mfa"].as_bool().context("missing mfa")?,
        };
        ensure!(
            session.uid.len() == 32
                && session.refresh.len() == 64
                && session.token.len() == 64
                && session.token != session.refresh,
            "session format"
        );
        Ok(session)
    }

    pub fn renew(&mut self, server: &Server) -> Result<()> {
        let reply = server.ok("refresh", "", json!({"refresh":self.refresh}))?;
        check_expiry(&reply)?;
        let next = field(&reply, "token")?;
        ensure!(next != self.token, "access token not rotated");
        server.expect("history", &self.token, json!({}), 401)?;
        self.token = next.into();
        server.ok("history", &self.token, json!({}))?;
        Ok(())
    }

    pub fn revoked(&self, server: &Server) -> Result<()> {
        server.expect("history", &self.token, json!({}), 401)?;
        server.expect("refresh", "", json!({"refresh":self.refresh}), 401)?;
        Ok(())
    }

    pub fn logout(&self, server: &Server) -> Result<()> {
        server.ok("logout", &self.token, json!({"refresh":self.refresh}))?;
        self.revoked(server)
    }
}

fn check_expiry(value: &Value) -> Result<()> {
    let expiry = value["expiresAt"].as_u64().context("missing expiry")?;
    ensure!(expiry.abs_diff(now() + 900) <= 10, "invalid session expiry");
    Ok(())
}

impl User {
    pub fn new(name: &str) -> Result<Self> {
        Ok(Self {
            name: name.trim().to_ascii_lowercase(),
            key: random_key().map_err(anyhow::Error::msg)?,
            password: encode(&random_key().map_err(anyhow::Error::msg)?).into_bytes(),
        })
    }

    fn context(&self) -> String {
        format!("StarSSH/v2/key/{}", self.name)
    }

    pub fn registration(&self, server: &Server, token: &str, grant: &str) -> Result<Value> {
        let start = ClientRegistration::<Suite>::start(&mut OsRng, &self.password)
            .map_err(|_| anyhow!("registration start"))?;
        let path = if token.is_empty() {
            "register/start"
        } else {
            "password/start"
        };
        let reply = server.ok(
            path,
            token,
            json!({
                "username":self.name, "message":encode(&start.message.serialize()),"grant":grant
            }),
        )?;
        let response = RegistrationResponse::deserialize(
            &decode(field(&reply, "message")?).map_err(anyhow::Error::msg)?,
        )
        .map_err(|_| anyhow!("registration response"))?;
        let result = start
            .state
            .finish(&mut OsRng, &self.password, response, Default::default())
            .map_err(|_| anyhow!("registration finish"))?;
        let wrapped = encrypt(&result.export_key[..32], &self.context(), &self.key)
            .map_err(anyhow::Error::msg)?;
        Ok(json!({"ticket":field(&reply,"ticket")?,
            "message":encode(&result.message.serialize()),"wrappedKey":wrapped}))
    }

    pub fn register(&self, server: &Server) -> Result<Session> {
        let body = self.registration(server, "", "")?;
        let session = server.ok("register/finish", "", body.clone())?;
        ensure!(
            session["wrappedKey"] == body["wrappedKey"],
            "registration key mismatch"
        );
        Session::from_reply(&session, self)
    }

    fn login_start(
        &self,
        server: &Server,
        password: &[u8],
    ) -> Result<(ClientLogin<Suite>, CredentialResponse<Suite>, String)> {
        let start = ClientLogin::<Suite>::start(&mut OsRng, password)
            .map_err(|_| anyhow!("login start"))?;
        let reply = server.ok(
            "login/start",
            "",
            json!({
                "username":self.name, "message":encode(&start.message.serialize())
            }),
        )?;
        let response = CredentialResponse::deserialize(
            &decode(field(&reply, "message")?).map_err(anyhow::Error::msg)?,
        )
        .map_err(|_| anyhow!("credential response"))?;
        Ok((start.state, response, field(&reply, "ticket")?.into()))
    }

    fn proof(&self, server: &Server, code: &str, purpose: &str) -> Result<(Value, Vec<u8>)> {
        let (state, response, ticket) = self.login_start(server, &self.password)?;
        let result = state
            .finish(&mut OsRng, &self.password, response, Default::default())
            .map_err(|_| anyhow!("login finish"))?;
        Ok((
            json!({"ticket":ticket, "message":encode(&result.message.serialize()),
            "code":code, "purpose":purpose}),
            result.export_key[..32].to_vec(),
        ))
    }

    pub fn login_request(&self, server: &Server, code: &str) -> Result<Value> {
        Ok(self.proof(server, code, "login")?.0)
    }

    pub fn login(&self, server: &Server, code: &str) -> Result<Session> {
        let (request, export) = self.proof(server, code, "login")?;
        let reply = server.ok("login/finish", "", request)?;
        let key = decrypt(&export, &self.context(), field(&reply, "wrappedKey")?)
            .map_err(anyhow::Error::msg)?;
        ensure!(key == self.key, "account key changed");
        Session::from_reply(&reply, self)
    }

    pub fn grant(&self, server: &Server, code: &str) -> Result<String> {
        let req = self.proof(server, code, "security")?.0;
        let reply = server.ok("login/finish", "", req)?;
        Ok(field(&reply, "grant")?.into())
    }

    pub fn rotate(&mut self, server: &Server, s: &Session) -> Result<Session> {
        let grant = self.grant(server, "")?;
        let pending = self.login_request(server, "")?;
        let next_password = encode(&random_key().map_err(anyhow::Error::msg)?).into_bytes();
        let old_password = std::mem::replace(&mut self.password, next_password);
        let body = self.registration(server, &s.token, &grant)?;
        let reply = server.ok("password/finish", &s.token, body.clone())?;
        let new = Session::from_reply(&reply, self)?;
        ensure!(
            new.uid == s.uid && reply["wrappedKey"] == body["wrappedKey"],
            "password reset account mismatch"
        );
        s.revoked(server)?;
        server.expect("login/finish", "", pending, 403)?;
        server.expect("password/finish", &new.token, body, 403)?;
        let (state, response, _) = self.login_start(server, &old_password)?;
        ensure!(
            state
                .finish(&mut OsRng, &old_password, response, Default::default())
                .is_err(),
            "old password still authenticates after rotation"
        );
        Ok(new)
    }

    pub fn reissued(&self, server: &Server, old: &Session, reply: &Value) -> Result<Session> {
        let s = Session::from_reply(reply, self)?;
        ensure!(s.uid == old.uid && s.mfa != old.mfa, "MFA session mismatch");
        old.revoked(server)?;
        Ok(s)
    }
}
