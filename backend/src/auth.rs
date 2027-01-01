use crate::{
    keys::{Keys, Suite},
    protocol::{hash, now, Error::Client, Request, Result, EXPIRED, INVALID, UNAUTHORIZED},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use opaque_ke::{
    CredentialFinalization, CredentialRequest, RegistrationRequest, RegistrationUpload,
    ServerLogin, ServerRegistration,
};
use rand_core::{OsRng, RngCore};
use rusqlite::{params, OptionalExtension, Transaction};
use serde_json::json;
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
use zeroize::Zeroizing;
mod factor;

type Credential = [u8; 32];
struct Account {
    id: String,
    generation: i64,
}
enum Ticket {
    Registration(String, Credential),
    Login(Account, Box<ServerLogin<Suite>>),
    Grant(Account),
    Password(Account, Credential),
    Factor(Account, Zeroizing<String>),
}

pub struct Auth {
    keys: Keys,
    tickets: HashMap<String, (Instant, Ticket)>,
    limits: HashMap<String, (Instant, u32)>,
    unknown: Credential,
}

fn random<const N: usize>() -> [u8; N] {
    let mut buf = [0; N];
    OsRng.fill_bytes(&mut buf);
    buf
}
fn token() -> String {
    hex::encode(random::<32>())
}

fn name(r: &Request) -> Option<String> {
    let s = r.username.trim().to_lowercase();
    ((3..=128).contains(&s.len())
        && s.as_bytes()[0].is_ascii_alphanumeric()
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.@+-".contains(&c)))
    .then_some(s)
}

fn record(r: &Request) -> Result<Vec<u8>> {
    if r.wrapped_key.0.len() != 60 {
        return Err(Client(400, "账户数据密钥格式无效"));
    }
    let upload = RegistrationUpload::<Suite>::deserialize(&r.message.0)
        .map_err(|_| Client(400, "注册凭据无效"))?;
    Ok(ServerRegistration::finish(upload).serialize().to_vec())
}

impl Account {
    fn verify(&self, tx: &Transaction, user: &str) -> Result<()> {
        let gen: i64 = tx.query_row("SELECT generation FROM users WHERE id=?", [user], |r| {
            r.get(0)
        })?;
        if self.id != user || self.generation != gen {
            return Err(INVALID);
        }
        Ok(())
    }
}

impl Auth {
    pub fn new(keys: Keys) -> Self {
        Self {
            keys,
            tickets: HashMap::new(),
            limits: HashMap::new(),
            unknown: random(),
        }
    }
    pub fn allow(&mut self, key: String, limit: u32) -> bool {
        let now = Instant::now();
        if self.limits.len() > 8192 {
            self.limits.retain(|_, v| now < v.0);
            if self.limits.len() > 8192 && !self.limits.contains_key(&key) {
                return false;
            }
        }
        let fresh = (now + Duration::from_secs(60), 0);
        let w = self.limits.entry(key).or_insert(fresh);
        if now >= w.0 {
            *w = fresh;
        }
        w.1 = w.1.saturating_add(1);
        w.1 <= limit
    }
    fn issue(&mut self, t: Ticket) -> Result<String> {
        let now = Instant::now();
        self.tickets.retain(|_, v| now < v.0);
        if self.tickets.len() >= 4096 {
            return Err(Client(429, "登录请求过多，请稍后重试"));
        }
        let id = token();
        self.tickets
            .insert(id.clone(), (now + Duration::from_secs(300), t));
        Ok(id)
    }
    fn take(&mut self, id: &str) -> Result<Ticket> {
        let (expiry, t) = self.tickets.remove(id).ok_or(EXPIRED)?;
        if Instant::now() >= expiry {
            return Err(EXPIRED);
        }
        Ok(t)
    }
    fn grant(&mut self, tx: &Transaction, user: &str, id: &str) -> Result<Account> {
        let Ticket::Grant(a) = self.take(id)? else {
            return Err(EXPIRED);
        };
        a.verify(tx, user)?;
        Ok(a)
    }
    fn registration(&mut self, r: &Request, make: impl FnOnce(Credential) -> Ticket) -> Result {
        let message = RegistrationRequest::deserialize(&r.message.0)
            .map_err(|_| Client(400, "注册消息无效"))?;
        let credential = random();
        let reply = ServerRegistration::start(&self.keys.setup, message, &credential)
            .map_err(|_| Client(400, "注册消息无效"))?;
        let ticket = self.issue(make(credential))?;
        Ok(json!({"message":STANDARD.encode(reply.message.serialize()),"ticket":ticket}))
    }
    pub fn register_start(&mut self, r: &Request) -> Result {
        let name = name(r).ok_or(Client(400, "用户名须为 3–128 位字母、数字或邮箱字符"))?;
        self.registration(r, |cred| Ticket::Registration(name, cred))
    }
    pub fn register_finish(&mut self, tx: &Transaction, r: &Request) -> Result {
        let Ticket::Registration(name, cred) = self.take(&r.ticket)? else {
            return Err(EXPIRED);
        };
        let record = record(r)?;
        let id = hex::encode(random::<16>());
        let n = tx.execute(
            "INSERT OR IGNORE INTO users(id,name,credential,record,wrapped) VALUES(?,?,?,?,?)",
            params![id, name, cred, record, r.wrapped_key.0],
        )?;
        if n != 1 {
            return Err(Client(10002, "用户名已存在"));
        }
        new_session(tx, &id)
    }
    pub fn login_start(&mut self, tx: &Transaction, r: &Request) -> Result {
        let name = name(r).ok_or(INVALID)?;
        if !self.allow(format!("login:{name}"), 25) {
            return Err(Client(429, "登录尝试过多，请稍后重试"));
        }
        let message = CredentialRequest::deserialize(&r.message.0).map_err(|_| INVALID)?;
        let stored = tx
            .query_row(
                "SELECT id,credential,record,generation FROM users WHERE name=?",
                [name],
                |row| {
                    Ok((
                        Account {
                            id: row.get(0)?,
                            generation: row.get(3)?,
                        },
                        row.get::<_, Credential>(1)?,
                        row.get::<_, Vec<u8>>(2)?,
                    ))
                },
            )
            .optional()?;
        let (account, credential, record) = match stored {
            Some((account, cred, record)) => {
                let file = ServerRegistration::deserialize(&record)
                    .map_err(|_| anyhow::anyhow!("invalid stored credential"))?;
                (account, cred, Some(file))
            }
            // opaque-ke generates the dummy response when there is no record.
            None => (
                Account {
                    id: String::new(),
                    generation: 0,
                },
                self.unknown,
                None,
            ),
        };
        let reply = ServerLogin::start(
            &mut OsRng,
            &self.keys.setup,
            record,
            message,
            &credential,
            Default::default(),
        )
        .map_err(|_| INVALID)?;
        let ticket = self.issue(Ticket::Login(account, Box::new(reply.state)))?;
        Ok(json!({"ticket":ticket,"message":STANDARD.encode(reply.message.serialize())}))
    }
    pub fn login_finish(&mut self, tx: &Transaction, r: &Request) -> Result {
        let Ticket::Login(account, state) = self.take(&r.ticket)? else {
            return Err(EXPIRED);
        };
        let proof = CredentialFinalization::deserialize(&r.message.0).map_err(|_| INVALID)?;
        state
            .finish(proof, Default::default())
            .map_err(|_| INVALID)?;
        if account.id.is_empty() {
            return Err(INVALID);
        }
        let (factor, gen) = tx.query_row(
            "SELECT factor,generation FROM users WHERE id=?",
            [&account.id],
            |row| Ok((row.get::<_, Option<Vec<u8>>>(0)?, row.get::<_, i64>(1)?)),
        )?;
        if gen != account.generation {
            return Err(INVALID);
        }
        if let Some(seed) = factor.filter(|v| !v.is_empty()) {
            if r.code.is_empty() {
                return Ok(json!({"needsCode":true}));
            }
            self.check_factor(tx, &account.id, &seed, &r.code)?;
        }
        if r.purpose == "security" {
            return Ok(json!({"grant":self.issue(Ticket::Grant(account))?}));
        }
        new_session(tx, &account.id)
    }
    pub fn password_start(&mut self, tx: &Transaction, user: &str, r: &Request) -> Result {
        let a = self.grant(tx, user, &r.grant)?;
        self.registration(r, |cred| Ticket::Password(a, cred))
    }
    pub fn password_finish(&mut self, tx: &Transaction, user: &str, r: &Request) -> Result {
        let Ticket::Password(a, cred) = self.take(&r.ticket)? else {
            return Err(EXPIRED);
        };
        a.verify(tx, user)?;
        let record = record(r)?;
        tx.execute(
            "UPDATE users SET credential=?,record=?,wrapped=? WHERE id=?",
            params![cred, record, r.wrapped_key.0, user],
        )?;
        reset_sessions(tx, user)
    }
}

pub fn authorized(tx: &Transaction, access: &str) -> Result<String> {
    tx.query_row(
        "SELECT user FROM sessions WHERE access=? AND access_until>?",
        params![hash(access), now()],
        |row| row.get(0),
    )
    .optional()?
    .ok_or(UNAUTHORIZED)
}

fn new_session(tx: &Transaction, user: &str) -> Result {
    let (name, wrapped, mfa) = tx.query_row(
        "SELECT name,wrapped,coalesce(length(factor),0)>0 FROM users WHERE id=?",
        [user],
        |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Vec<u8>>(1)?,
                row.get::<_, bool>(2)?,
            ))
        },
    )?;
    let now = now();
    let access = token();
    let refresh = token();
    tx.execute("DELETE FROM sessions WHERE refresh_until<=?", [now])?;
    tx.execute(
        "INSERT INTO sessions VALUES(?,?,?,?,?)",
        params![
            hash(&access),
            hash(&refresh),
            user,
            now + 900,
            now + 90 * 86400
        ],
    )?;
    Ok(
        json!({"userId":user,"username":name,"token":access,"refresh":refresh,"expiresAt":now+900,"wrappedKey":STANDARD.encode(wrapped),"mfa":mfa}),
    )
}
fn reset_sessions(tx: &Transaction, user: &str) -> Result {
    tx.execute(
        "UPDATE users SET generation=generation+1 WHERE id=?",
        [user],
    )?;
    tx.execute("DELETE FROM sessions WHERE user=?", [user])?;
    new_session(tx, user)
}
pub fn refresh(tx: &Transaction, r: &Request) -> Result {
    let now = now();
    let token = token();
    let n=tx.execute("UPDATE sessions SET access=?,access_until=?,refresh_until=? WHERE refresh=? AND refresh_until>?",params![hash(&token),now+900,now+90*86400,hash(&r.refresh),now])?;
    if n != 1 {
        return Err(UNAUTHORIZED);
    }
    Ok(json!({"token":token,"expiresAt":now+900}))
}
pub fn logout(tx: &Transaction, user: &str, r: &Request) -> Result {
    tx.execute(
        "DELETE FROM sessions WHERE user=? AND refresh=?",
        params![user, hash(&r.refresh)],
    )?;
    Ok(json!({}))
}
