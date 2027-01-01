use anyhow::{ensure, Context, Result};
use data_encoding::BASE32_NOPAD;
use ring::hmac;
use serde_json::json;
use std::collections::BTreeSet;
use sync_interop::{field, now, Server, Session, User};

pub struct Factor {
    secret: Vec<u8>,
    last: u64,
    recovery: Vec<String>,
}

// The desktop accepts a six digit code from an authenticator. Use the same RFC 6238
// HMAC-SHA1 default as the server, without having to log the provisioning URL.
fn totp(secret: &[u8], step: u64) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, secret);
    let hash = hmac::sign(&key, &step.to_be_bytes());
    let digest = hash.as_ref();
    let offset = (digest[19] & 15) as usize;
    let value = u32::from_be_bytes(digest[offset..offset + 4].try_into().unwrap()) & 0x7fff_ffff;
    format!("{:06}", value % 1_000_000)
}

impl Factor {
    pub fn enable(server: &Server, u: &User, s: &Session) -> Result<(Self, Session)> {
        let grant = u.grant(server, "")?;
        let setup = server.ok("factor/setup", &s.token, json!({"grant":grant}))?;
        server.expect("factor/setup", &s.token, json!({"grant":grant}), 403)?;
        let uri =
            reqwest::Url::parse(field(&setup, "uri")?).context("invalid authenticator URI")?;
        let seed = field(&setup, "secret")?;
        ensure!(
            uri.scheme() == "otpauth"
                && uri.host_str() == Some("totp")
                && uri.query_pairs().any(|(k, v)| k == "secret" && v == seed)
                && uri
                    .query_pairs()
                    .any(|(k, v)| k == "issuer" && v == "StarSSH"),
            "authenticator URI mismatch"
        );
        let secret = BASE32_NOPAD
            .decode(seed.trim_end_matches('=').as_bytes())
            .context("invalid TOTP seed")?;
        let last = now() / 30;
        let reply = server.ok(
            "factor/enable",
            &s.token,
            json!({
                "ticket":field(&setup,"ticket")?, "code":totp(&secret,last)
            }),
        )?;
        let session = u.reissued(server, s, &reply)?;
        let recovery: Vec<String> = serde_json::from_value(reply["codes"].clone())?;
        ensure!(
            recovery.len() == 8
                && recovery.iter().collect::<BTreeSet<_>>().len() == 8
                && recovery
                    .iter()
                    .all(|x| x.len() == 20 && x.bytes().all(|b| b.is_ascii_hexdigit())),
            "invalid recovery code list"
        );
        Ok((
            Self {
                secret,
                last,
                recovery,
            },
            session,
        ))
    }

    pub fn verify(&mut self, server: &Server, u: &User, s: &Session) -> Result<()> {
        let pending = u.login_request(server, "")?;
        ensure!(
            server.ok("login/finish", "", pending.clone())? == json!({"needsCode":true}),
            "expected second factor challenge"
        );
        server.expect("login/finish", "", pending, 403)?;
        // Enrollment already consumed its time step on the previous process.
        let used = totp(&self.secret, self.last);
        server.expect("login/finish", "", u.login_request(server, &used)?, 403)?;
        // Both implementations allow one step of clock drift. Using the next
        // step after enrollment avoids sleeping and tests the monotonic check.
        let step = (now() / 30).max(self.last + 1);
        let code = totp(&self.secret, step);
        let fresh = u.login(server, &code)?;
        ensure!(fresh.uid == s.uid && fresh.mfa, "TOTP login mismatch");
        server.expect("login/finish", "", u.login_request(server, &code)?, 403)?;
        fresh.logout(server)?;
        self.last = step;
        Ok(())
    }

    pub fn disable(&self, server: &Server, u: &User, s: &Session) -> Result<Session> {
        let recovery = self.recovery[0].to_ascii_uppercase();
        let by_recovery = u.login(server, &recovery)?;
        ensure!(
            by_recovery.mfa && by_recovery.uid == s.uid,
            "recovery account mismatch"
        );
        server.expect("login/finish", "", u.login_request(server, &recovery)?, 403)?;
        let grant = u.grant(server, &self.recovery[1])?;
        let reply = server.ok("factor/disable", &s.token, json!({"grant":grant}))?;
        let replaced = u.reissued(server, s, &reply)?;
        by_recovery.revoked(server)?;
        Ok(replaced)
    }
}
