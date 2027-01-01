use crate::{
    auth::{self, Auth},
    changes,
    keys::Keys,
    protocol::{Error, Request, Result, UNAUTHORIZED},
};
use rusqlite::{Connection, TransactionBehavior};
use std::{net::IpAddr, path::Path, time::Duration};

#[cfg(test)]
mod tests;

pub struct Store {
    db: Connection,
    auth: Auth,
}
#[derive(Clone, Copy)]
pub enum Operation {
    RegisterStart,
    RegisterFinish,
    LoginStart,
    LoginFinish,
    Refresh,
    Logout,
    FactorSetup,
    FactorEnable,
    FactorDisable,
    PasswordStart,
    PasswordFinish,
    Pull,
    Push,
    History,
    Version,
}

impl Store {
    pub fn open(path: &Path, master: &[u8; 32]) -> anyhow::Result<Self> {
        let mut db = Connection::open(path)?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.pragma_update(None, "journal_mode", "WAL")?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch(include_str!("schema.sql"))?;
        let auth = Auth::new(Keys::load(&tx, master)?);
        tx.commit()?;
        Ok(Self { db, auth })
    }
    pub fn handle(
        &mut self,
        op: Operation,
        ip: IpAddr,
        access: Option<&str>,
        r: Request,
        cancelled: impl FnOnce() -> bool,
    ) -> Result {
        use Operation::*;
        let interactive = matches!(
            op,
            RegisterStart | RegisterFinish | LoginStart | LoginFinish
        );
        if interactive && !self.auth.allow(format!("ip:{ip}"), 120) {
            return Err(Error::Client(429, "请求过多，请稍后重试"));
        }
        let tx = self.db.transaction()?;
        let user = if interactive || matches!(op, Refresh) {
            String::new()
        } else {
            auth::authorized(&tx, access.ok_or(UNAUTHORIZED)?)?
        };
        let data = match op {
            RegisterStart => self.auth.register_start(&r),
            RegisterFinish => self.auth.register_finish(&tx, &r),
            LoginStart => self.auth.login_start(&tx, &r),
            LoginFinish => self.auth.login_finish(&tx, &r),
            Refresh => auth::refresh(&tx, &r),
            Logout => auth::logout(&tx, &user, &r),
            FactorSetup => self.auth.factor_setup(&tx, &user, &r),
            FactorEnable => self.auth.factor_enable(&tx, &user, &r),
            FactorDisable => self.auth.factor_disable(&tx, &user, &r),
            PasswordStart => self.auth.password_start(&tx, &user, &r),
            PasswordFinish => self.auth.password_finish(&tx, &user, &r),
            Pull => changes::pull(&tx, &user, &r),
            Push => changes::push(&tx, &user, &r),
            History => changes::history(&tx, &user),
            Version => changes::version(&tx, &user, &r),
        }?;
        if cancelled() {
            return Err(anyhow::anyhow!("client disconnected before commit").into());
        }
        tx.commit()?;
        Ok(data)
    }
}
