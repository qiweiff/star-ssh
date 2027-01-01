//! Black-box client for the local compatibility and benchmark executables.
mod auth;
mod http;

// Use the desktop wire format directly so a change to envelopes or AAD is visible here.
#[path = "../../../../src-tauri/src/config_sync/crypto.rs"]
mod wire;

pub use auth::{Session, User};
pub use http::{field, now, Server};

pub mod crypto {
    pub fn encrypt(key: &[u8], id: &str, data: &[u8]) -> Result<String, String> {
        super::wire::encrypt(key, id, data)
    }

    pub fn decrypt(key: &[u8], id: &str, body: &str) -> Result<Vec<u8>, String> {
        super::wire::decrypt(key, id, body)
    }

    pub fn encode(data: &[u8]) -> String {
        super::wire::encode(data)
    }
}
