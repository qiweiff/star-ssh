use data_encoding::{BASE32, BASE32_NOPAD};
use reqwest::Url;
use ring::hmac;

pub(crate) struct SshTotp {
    key: hmac::Key,
    digits: usize,
    period: u64,
}

impl SshTotp {
    pub(crate) fn parse(value: &str) -> Result<Self, String> {
        let value = value.trim();
        if value.len() > 4096 {
            return Err("TOTP 配置过长".into());
        }
        let (mut algorithm, mut digits, mut period) = (hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, 6, 30);
        let secret = if value.contains("://") {
            let uri = Url::parse(value).map_err(|_| "otpauth 链接格式有误")?;
            if uri.scheme() != "otpauth" || uri.host_str() != Some("totp") {
                return Err("请输入 otpauth://totp/ 链接".into());
            }
            let mut secret = None;
            let mut seen = std::collections::HashSet::new();
            for (name, value) in uri.query_pairs() {
                if matches!(name.as_ref(), "secret" | "algorithm" | "digits" | "period")
                    && !seen.insert(name.to_string())
                {
                    return Err("otpauth 链接包含重复的 TOTP 参数".into());
                }
                match name.as_ref() {
                    "secret" => secret = Some(value.into_owned()),
                    "algorithm" => {
                        algorithm = match value.to_ascii_uppercase().as_str() {
                            "SHA1" => hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY,
                            "SHA256" => hmac::HMAC_SHA256,
                            "SHA512" => hmac::HMAC_SHA512,
                            _ => return Err("TOTP 算法须为 SHA1、SHA256 或 SHA512".into()),
                        };
                    }
                    "digits" => {
                        digits = match value.as_ref() {
                            "6" => 6,
                            "8" => 8,
                            _ => return Err("TOTP 验证码须为 6 位或 8 位".into()),
                        };
                    }
                    "period" => {
                        period = value
                            .parse()
                            .ok()
                            .filter(|period| *period > 0)
                            .ok_or("TOTP 周期须为大于 0 的秒数")?;
                    }
                    _ => {}
                }
            }
            secret.ok_or("otpauth 链接缺少 secret 参数")?
        } else {
            value.to_owned()
        };
        let base32 = secret
            .bytes()
            .filter(|byte| !byte.is_ascii_whitespace())
            .map(|byte| byte.to_ascii_uppercase())
            .collect::<Vec<_>>();
        let encoding = if base32.ends_with(b"=") {
            BASE32
        } else {
            BASE32_NOPAD
        };
        let secret = encoding
            .decode(&base32)
            .map_err(|_| "请输入有效的 Base32 TOTP 密钥")?;
        if secret.is_empty() {
            return Err("请输入 TOTP 密钥".into());
        }
        Ok(Self {
            key: hmac::Key::new(algorithm, &secret),
            digits,
            period,
        })
    }

    pub(crate) fn current_code(&self) -> Result<String, String> {
        Ok(self.code_at(crate::paths::current_timestamp()?))
    }

    fn code_at(&self, timestamp: u64) -> String {
        let mac = hmac::sign(&self.key, &(timestamp / self.period).to_be_bytes());
        let bytes = mac.as_ref();
        let offset = (bytes[bytes.len() - 1] & 0x0f) as usize;
        let truncated =
            u32::from_be_bytes(bytes[offset..offset + 4].try_into().unwrap()) & 0x7fff_ffff;
        format!(
            "{:0width$}",
            truncated % 10_u32.pow(self.digits as u32),
            width = self.digits
        )
    }
}

#[tauri::command]
pub(crate) fn validate_ssh_totp(value: &str) -> Result<(), String> {
    SshTotp::parse(value).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_rfc_6238_codes_and_honors_uri_parameters() {
        for (algorithm, secret, expected) in [
            ("SHA1", b"12345678901234567890".as_slice(), "94287082"),
            (
                "SHA256",
                b"12345678901234567890123456789012".as_slice(),
                "46119246",
            ),
            (
                "SHA512",
                b"1234567890123456789012345678901234567890123456789012345678901234".as_slice(),
                "90693936",
            ),
        ] {
            let secret = BASE32_NOPAD.encode(secret);
            let uri = format!(
                "otpauth://totp/ssh?secret={secret}&algorithm={algorithm}&digits=8&period=15"
            );
            assert_eq!(SshTotp::parse(&uri).unwrap().code_at(29), expected);
        }
        let totp = SshTotp::parse(" gezd gnbv gy3t qojq gezd gnbv gy3t qojq ").unwrap();
        assert_eq!(totp.code_at(59), "287082");
    }

    #[test]
    fn rejects_invalid_or_non_totp_configuration() {
        for input in [
            "",
            "invalid-seed",
            "otpauth://hotp/ssh?secret=JBSWY3DPEHPK3PXP&counter=1",
            "otpauth://totp/ssh?digits=6",
            "otpauth://totp/ssh?secret=JBSWY3DPEHPK3PXP&period=0",
            "otpauth://totp/ssh?secret=JBSWY3DPEHPK3PXP&digits=6&digits=8",
        ] {
            assert!(SshTotp::parse(input).is_err());
        }
    }
}
