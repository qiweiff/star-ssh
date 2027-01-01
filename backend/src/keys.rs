use aes_gcm::{
    aead::{Aead, AeadCore, Payload},
    Aes256Gcm, KeyInit, Nonce,
};
use anyhow::{ensure, Context, Result};
use opaque_ke::{argon2::Argon2, CipherSuite, Ristretto255, ServerSetup, TripleDh};
use rand_core::OsRng;
use rusqlite::{Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

pub struct Suite;
impl CipherSuite for Suite {
    type OprfCs = Ristretto255;
    type KeyExchange = TripleDh<Ristretto255, sha2::Sha512>;
    type Ksf = Argon2<'static>;
}

pub struct Keys {
    pub setup: ServerSetup<Suite>,
    seal: Aes256Gcm,
}

// Go's NewGCMWithRandomNonce stores nonce || ciphertext || authentication tag.
fn encrypt(seal: &Aes256Gcm, clear: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let mut blob = nonce.to_vec();
    blob.extend(
        seal.encrypt(&nonce, Payload { msg: clear, aad })
            .ok()
            .context("seal server data")?,
    );
    Ok(blob)
}
fn decrypt(seal: &Aes256Gcm, blob: &[u8], aad: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    ensure!(blob.len() >= 28, "invalid sealed data");
    let (nonce, msg) = blob.split_at(12);
    Ok(Zeroizing::new(
        seal.decrypt(Nonce::from_slice(nonce), Payload { msg, aad })
            .ok()
            .context("cannot unlock v2 server keys")?,
    ))
}

// bytemare/opaque v0.18 ServerKeyMaterial.Encode: group, then four
// uint16-length-prefixed vectors. The identity is the encoded public key.
fn encode_setup(setup: &ServerSetup<Suite>) -> Zeroizing<Vec<u8>> {
    let raw = Zeroizing::new(setup.serialize().to_vec());
    let public = setup.keypair().public().serialize();
    let mut out = Zeroizing::new(Vec::with_capacity(169));
    out.push(1);
    for field in [&raw[64..96], &public[..], &raw[..64], &public[..]] {
        out.extend((field.len() as u16).to_be_bytes());
        out.extend(field);
    }
    out
}

fn decode_setup(data: &[u8]) -> Result<ServerSetup<Suite>> {
    ensure!(data.len() == 169 && data[0] == 1, "unexpected OPAQUE setup");
    let mut rest = &data[1..];
    let mut field = |n: usize| -> Result<&[u8]> {
        ensure!(
            rest[..2] == (n as u16).to_be_bytes(),
            "invalid OPAQUE field"
        );
        let (value, next) = rest[2..].split_at(n);
        rest = next;
        Ok(value)
    };
    let private = field(32)?;
    let public = field(32)?;
    let seed = field(64)?;
    let identity = field(32)?;
    // opaque-ke also stores a dummy public key for unknown accounts. As in
    // the previous server, this one value is freshly generated at startup.
    let mut raw = Zeroizing::new(ServerSetup::<Suite>::new(&mut OsRng).serialize().to_vec());
    raw[..64].copy_from_slice(seed);
    raw[64..96].copy_from_slice(private);
    let setup = ServerSetup::<Suite>::deserialize(&raw)
        .ok()
        .context("invalid OPAQUE setup")?;
    ensure!(
        &setup.keypair().public().serialize()[..] == public && identity == public,
        "inconsistent OPAQUE setup"
    );
    Ok(setup)
}

impl Keys {
    pub fn load(db: &Connection, master: &[u8; 32]) -> Result<Self> {
        let key = Sha256::new()
            .chain_update(b"starssh/v2/server-secrets\0")
            .chain_update(master)
            .finalize();
        let seal = Aes256Gcm::new(&key);
        let aad = b"OPAQUE setup";
        let value: Option<Vec<u8>> = db
            .query_row("SELECT value FROM settings WHERE key='opaque'", [], |row| {
                row.get(0)
            })
            .optional()?;
        let setup = if let Some(blob) = value {
            decode_setup(&decrypt(&seal, &blob, aad)?)?
        } else {
            let populated: bool =
                db.query_row("SELECT EXISTS(SELECT 1 FROM users)", [], |r| r.get(0))?;
            ensure!(!populated, "missing OPAQUE setup for existing users");
            let setup = ServerSetup::<Suite>::new(&mut OsRng);
            let blob = encrypt(&seal, &encode_setup(&setup), aad)?;
            db.execute("INSERT INTO settings VALUES('opaque',?)", [blob])?;
            setup
        };
        Ok(Self { setup, seal })
    }
    pub fn seal_factor(&self, user: &str, seed: &[u8]) -> Result<Vec<u8>> {
        encrypt(&self.seal, seed, user.as_bytes())
    }
    pub fn open_factor(&self, user: &str, blob: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        decrypt(&self.seal, blob, user.as_bytes())
    }
}
