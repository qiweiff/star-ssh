use base64::{engine::general_purpose::STANDARD, Engine};
use ring::{
    aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM},
    rand::{SecureRandom, SystemRandom},
};

pub(super) fn encode(data: &[u8]) -> String {
    STANDARD.encode(data)
}
pub(super) fn decode(data: &str) -> Result<Vec<u8>, String> {
    STANDARD.decode(data).map_err(|_| "同步密文编码无效".into())
}
pub(super) fn random_key() -> Result<Vec<u8>, String> {
    let mut key = vec![0; 32];
    SystemRandom::new()
        .fill(&mut key)
        .map_err(|_| "无法生成数据密钥")?;
    Ok(key)
}
fn cipher(key: &[u8]) -> Result<LessSafeKey, String> {
    UnboundKey::new(&AES_256_GCM, key)
        .map(LessSafeKey::new)
        .map_err(|_| "数据密钥无效".into())
}
pub(super) fn encrypt(key: &[u8], context: &str, data: &[u8]) -> Result<String, String> {
    let mut nonce = [0; 12];
    SystemRandom::new()
        .fill(&mut nonce)
        .map_err(|_| "无法生成加密随机数")?;
    let mut body = data.to_vec();
    cipher(key)?
        .seal_in_place_append_tag(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(context.as_bytes()),
            &mut body,
        )
        .map_err(|_| "无法加密配置")?;
    Ok(encode(&[nonce.as_slice(), body.as_slice()].concat()))
}
pub(super) fn decrypt(key: &[u8], context: &str, data: &str) -> Result<Vec<u8>, String> {
    let mut body = decode(data)?;
    let (iv, data) = body.split_at_mut_checked(12).ok_or("同步密文不完整")?;
    let nonce = Nonce::try_assume_unique_for_key(iv).map_err(|_| "同步随机数无效")?;
    Ok(cipher(key)?
        .open_in_place(nonce, Aad::from(context.as_bytes()), data)
        .map_err(|_| "同步密文校验失败")?
        .to_vec())
}
