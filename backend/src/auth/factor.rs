use super::{random, reset_sessions, Auth, Ticket};
use crate::protocol::{hash, now, Error::Client, Request, Result, EXPIRED, INVALID};
use data_encoding::BASE32_NOPAD;
use hmac::{Hmac, Mac};
use rusqlite::{params, Transaction};
use serde_json::json;
use sha1::Sha1;
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

// Same six-digit TOTP profile and skew window as the original accounts.
fn valid_step(seed: &[u8], code: &str, current: i64) -> Option<i64> {
    let key = Zeroizing::new(BASE32_NOPAD.decode(seed).ok()?);
    let mac = Hmac::<Sha1>::new_from_slice(&key).ok()?;
    for step in [current, current - 1, current + 1] {
        let mut h = mac.clone();
        h.update(&step.to_be_bytes());
        let digest = h.finalize().into_bytes();
        let i = (digest[19] & 15) as usize;
        let number = u32::from_be_bytes(digest[i..i + 4].try_into().ok()?) & 0x7fff_ffff;
        let expected = format!("{:06}", number % 1_000_000);
        if bool::from(expected.as_bytes().ct_eq(code.trim().as_bytes())) {
            return Some(step);
        }
    }
    None
}

impl Auth {
    pub(super) fn check_factor(
        &mut self,
        tx: &Transaction,
        user: &str,
        encrypted: &[u8],
        code: &str,
    ) -> Result<()> {
        if !self.allow(format!("factor:{user}"), 8) {
            return Err(Client(429, "验证码尝试过多，请稍后重试"));
        }
        let code = code.trim();
        if code.len() != 6 {
            let deleted = tx.execute(
                "DELETE FROM recovery WHERE user=? AND digest=?",
                params![user, hash(&code.to_lowercase())],
            )?;
            return if deleted == 1 { Ok(()) } else { Err(INVALID) };
        }
        let seed = self.keys.open_factor(user, encrypted)?;
        let step = valid_step(&seed, code, now() / 30).ok_or(INVALID)?;
        if tx.execute(
            "UPDATE users SET last_step=? WHERE id=? AND last_step<?",
            params![step, user, step],
        )? != 1
        {
            return Err(Client(403, "验证码已使用，请等待下一个验证码"));
        }
        Ok(())
    }
    pub fn factor_setup(&mut self, tx: &Transaction, user: &str, r: &Request) -> Result {
        let a = self.grant(tx, user, &r.grant)?;
        let (name, enabled) = tx.query_row(
            "SELECT name,coalesce(length(factor),0)>0 FROM users WHERE id=?",
            [user],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, bool>(1)?)),
        )?;
        if enabled {
            return Err(Client(400, "请先关闭原双重验证"));
        }
        let secret = Zeroizing::new(BASE32_NOPAD.encode(&random::<20>()));
        let uri=format!("otpauth://totp/StarSSH:{name}?algorithm=SHA1&digits=6&issuer=StarSSH&period=30&secret={}",secret.as_str());
        let id = self.issue(Ticket::Factor(a, secret.clone()))?;
        Ok(json!({"ticket":id,"uri":uri,"secret":secret.as_str()}))
    }
    pub fn factor_enable(&mut self, tx: &Transaction, user: &str, r: &Request) -> Result {
        let Ticket::Factor(a, secret) = self.take(&r.ticket)? else {
            return Err(EXPIRED);
        };
        a.verify(tx, user)?;
        let step = valid_step(secret.as_bytes(), &r.code, now() / 30)
            .ok_or(Client(400, "验证码无效，请重新绑定"))?;
        let factor = self.keys.seal_factor(user, secret.as_bytes())?;
        tx.execute(
            "UPDATE users SET factor=?,last_step=? WHERE id=?",
            params![factor, step, user],
        )?;
        let mut codes = Vec::with_capacity(8);
        for _ in 0..8 {
            let code = hex::encode(random::<10>());
            tx.execute(
                "INSERT INTO recovery VALUES(?,?)",
                params![user, hash(&code)],
            )?;
            codes.push(code);
        }
        let mut result = reset_sessions(tx, user)?;
        result["codes"] = json!(codes);
        Ok(result)
    }
    pub fn factor_disable(&mut self, tx: &Transaction, user: &str, r: &Request) -> Result {
        self.grant(tx, user, &r.grant)?;
        tx.execute(
            "UPDATE users SET factor=NULL,last_step=-1 WHERE id=?",
            [user],
        )?;
        tx.execute("DELETE FROM recovery WHERE user=?", [user])?;
        reset_sessions(tx, user)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn six_digit_totp_window() {
        let key = BASE32_NOPAD.encode(b"12345678901234567890");
        for current in [0, 1, 2] {
            assert_eq!(valid_step(key.as_bytes(), "287082", current), Some(1));
        }
        assert_eq!(valid_step(key.as_bytes(), "287082", 3), None);
    }
}
