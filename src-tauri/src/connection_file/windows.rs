use std::{path::Path, slice};
use windows::{
    core::PCWSTR,
    Win32::{
        Foundation::{LocalFree, HLOCAL},
        Security::Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        },
    },
};

pub(super) fn encrypt(_: &Path, content: &[u8]) -> Result<Vec<u8>, String> {
    transform(content, true)
}

pub(super) fn decrypt(_: &Path, content: &[u8]) -> Result<Vec<u8>, String> {
    transform(content, false)
}

fn transform(content: &[u8], protect: bool) -> Result<Vec<u8>, String> {
    if content.is_empty() {
        return Err("Empty connection file".into());
    }
    let input = CRYPT_INTEGER_BLOB {
        cbData: content
            .len()
            .try_into()
            .map_err(|_| "Connection file is too large")?,
        pbData: content.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    // DPAPI reads input and returns a separate allocation owned by LocalFree.
    unsafe {
        if protect {
            CryptProtectData(
                &input,
                PCWSTR::null(),
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
        .map_err(|error| error.to_string())?;
        let bytes = if output.cbData == 0 {
            Vec::new()
        } else {
            slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec()
        };
        let _ = LocalFree(Some(HLOCAL(output.pbData.cast())));
        Ok(bytes)
    }
}
