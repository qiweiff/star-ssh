use super::run_site_certs_helper_parsed;
use crate::{
    config_sync::ensure_configuration_dir as ensure_data_dir, connection_file,
    helper_transfer::shell_escape_arg, local_ipc::write_private_file, models::ConnectionConfig,
};
use base64::{engine::general_purpose, Engine as _};
use rcgen::{
    BasicConstraints, CertificateParams, CertificateSigningRequestParams, DistinguishedName,
    DnType, ExtendedKeyUsagePurpose, IsCa, Issuer, KeyPair, KeyUsagePurpose, PublicKeyData,
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs, io, path::Path};
use tauri::{AppHandle, Emitter};
use time::{Duration, OffsetDateTime};
use x509_parser::pem::parse_x509_pem;

const CA_DIR: &str = "ca";
pub(crate) const CA_LIBRARY_PATH: &str = "ca/authorities.json";
pub(crate) const LEGACY_CA_KEY_PATH: &str = "ca/ca.key";
pub(crate) const LEGACY_CA_CERT_PATH: &str = "ca/ca.crt";
pub(crate) const CA_LIBRARY_CHANGED: &str = "local-cas-changed";
const CERT_CLOCK_SKEW: Duration = Duration::minutes(5);
const CA_CERT_VALIDITY: Duration = Duration::days(365 * 20);
const SERVER_CERT_VALIDITY: Duration = Duration::days(365 * 5);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CaGenerateRequest {
    #[serde(default)]
    pub(crate) common_name: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CaExportRequest {
    pub(crate) target_path: String,
    pub(crate) ca_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CaImportRequest {
    pub(crate) cert_path: String,
    pub(crate) key_path: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CaStatus {
    id: String,
    common_name: String,
    fingerprint_sha256: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CaTrustRequest {
    connection: ConnectionConfig,
    ca_id: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TrustResult {
    pub(crate) trusted: bool,
    pub(crate) installed_fingerprint: Option<String>,
    pub(crate) cert_path: Option<String>,
    pub(crate) refresh_command: Option<String>,
    pub(crate) os_id: Option<String>,
    pub(crate) expected_fingerprint: Option<String>,
    pub(crate) fingerprint_matches: bool,
    pub(crate) install_requires_root_like: bool,
}

#[tauri::command]
pub(crate) fn site_certs_ca_list(app: AppHandle) -> Result<Vec<CaStatus>, String> {
    let data_dir = ensure_data_dir(&app)?;
    let library = load_ca_library(&data_dir)?;
    let mut statuses = library
        .iter()
        .map(|(id, ca)| ca_status(id, ca))
        .collect::<Result<Vec<_>, _>>()?;
    statuses.sort_by(|left, right| {
        left.common_name
            .cmp(&right.common_name)
            .then(left.id.cmp(&right.id))
    });
    Ok(statuses)
}

#[tauri::command]
pub(crate) fn site_certs_ca_generate(
    app: AppHandle,
    request: CaGenerateRequest,
) -> Result<CaStatus, String> {
    let common_name = request
        .common_name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("star-ssh local CA");
    add_ca(&app, generate_ca_material(common_name)?)
}

fn generate_ca_material(common_name: &str) -> Result<CaMaterial, String> {
    let key_pair =
        KeyPair::generate().map_err(|error| format!("Could not generate CA key: {error}"))?;
    let mut distinguished_name = DistinguishedName::new();
    distinguished_name.push(DnType::CommonName, common_name);

    let mut params = CertificateParams::default();
    params.distinguished_name = distinguished_name;
    params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    params.key_usages = vec![
        KeyUsagePurpose::KeyCertSign,
        KeyUsagePurpose::CrlSign,
        KeyUsagePurpose::DigitalSignature,
    ];
    let (not_before, not_after) = certificate_validity(CA_CERT_VALIDITY);
    params.not_before = not_before;
    params.not_after = not_after;

    let cert = params
        .self_signed(&key_pair)
        .map_err(|error| format!("Could not generate CA certificate: {error}"))?;
    Ok(CaMaterial {
        key_pem: key_pair.serialize_pem(),
        cert_pem: cert.pem(),
    })
}

#[tauri::command]
pub(crate) fn site_certs_ca_export_cert(
    app: AppHandle,
    request: CaExportRequest,
) -> Result<(), String> {
    let ca = read_ca_material(&app, request.ca_id.as_deref())?;
    let destination = Path::new(&request.target_path);
    let directory = destination
        .parent()
        .ok_or("请选择证书导出目录")?
        .canonicalize()
        .map_err(|error| format!("无法打开证书导出目录：{error}"))?;
    let ca_directory = ensure_data_dir(&app)?
        .join(CA_DIR)
        .canonicalize()
        .map_err(|error| format!("无法打开本地 CA 目录：{error}"))?;
    if directory.starts_with(ca_directory) {
        return Err("请选择本地 CA 库以外的位置导出证书".into());
    }
    let filename = destination.file_name().ok_or("请输入证书文件名")?;
    write_private_file(&directory.join(filename), ca.cert_pem.as_bytes())
        .map_err(|error| format!("Could not export CA certificate: {error}"))
}

#[tauri::command]
pub(crate) fn site_certs_ca_import(
    app: AppHandle,
    request: CaImportRequest,
) -> Result<CaStatus, String> {
    let cert_pem = fs::read_to_string(&request.cert_path)
        .map_err(|error| format!("Could not read CA certificate: {error}"))?;
    let key_pem = fs::read_to_string(&request.key_path)
        .map_err(|error| format!("Could not read CA key: {error}"))?;
    add_ca(&app, CaMaterial { cert_pem, key_pem })
}

#[tauri::command]
pub(crate) async fn site_certs_trust_install(
    app: AppHandle,
    request: CaTrustRequest,
) -> Result<TrustResult, String> {
    let ca = read_ca_material(&app, request.ca_id.as_deref())?;
    let encoded_cert = general_purpose::STANDARD.encode(ca.cert_pem.as_bytes());
    run_site_certs_helper_parsed(
        request.connection,
        &format!(
            "site-certs trust install --ca-cert {} --json",
            shell_escape_arg(&encoded_cert)
        ),
        "trust result",
    )
    .await
}

#[tauri::command]
pub(crate) async fn site_certs_trust_check(
    app: AppHandle,
    request: CaTrustRequest,
) -> Result<TrustResult, String> {
    let ca = read_ca_material(&app, request.ca_id.as_deref())?;
    let fingerprint = trust_fingerprint(&ca.cert_pem);
    run_site_certs_helper_parsed(
        request.connection,
        &format!(
            "site-certs trust check --ca-fingerprint {} --json",
            shell_escape_arg(&fingerprint)
        ),
        "trust result",
    )
    .await
}

#[derive(Clone, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CaMaterial {
    pub(crate) key_pem: String,
    pub(crate) cert_pem: String,
}

pub(crate) type CaLibrary = BTreeMap<String, CaMaterial>;

// Keep each file's logical contents intact so an interrupted sync journal can
// still compare and replay its pending CA edits after the storage upgrade.
pub(crate) fn migrate_plaintext_ca_files(data_dir: &Path) -> Result<(), String> {
    let mut errors = Vec::new();
    for name in [CA_LIBRARY_PATH, LEGACY_CA_KEY_PATH] {
        let path = data_dir.join(name);
        let result = (|| {
            let bytes = match fs::read(&path) {
                Ok(bytes) => bytes,
                Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
                Err(error) => return Err(format!("无法读取旧版 CA 文件 {name}：{error}")),
            };
            if connection_file::is_encrypted(&bytes) {
                return Ok(());
            }
            if name == CA_LIBRARY_PATH {
                serde_json::from_slice::<CaLibrary>(&bytes)
                    .map_err(|_| "旧版本地 CA 库格式有误")?;
            } else {
                std::str::from_utf8(&bytes).map_err(|_| "旧版 CA 私钥格式有误")?;
            }
            connection_file::write_in(data_dir, &path, &bytes)
        })();
        if let Err(error) = result {
            errors.push(error);
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("\n"))
    }
}

pub(crate) fn load_ca_library(data_dir: &Path) -> Result<CaLibrary, String> {
    let library_path = data_dir.join(CA_LIBRARY_PATH);
    let mut library: CaLibrary = match fs::read(&library_path) {
        Ok(bytes) => serde_json::from_slice(&connection_file::decrypt(&library_path, &bytes)?)
            .map_err(|_| "本地 CA 库格式有误")?,
        Err(error) if error.kind() == io::ErrorKind::NotFound => CaLibrary::new(),
        Err(error) => return Err(format!("无法读取本地 CA 库：{error}")),
    };
    let legacy_cert = data_dir.join(LEGACY_CA_CERT_PATH);
    let legacy_key = data_dir.join(LEGACY_CA_KEY_PATH);
    if legacy_cert.is_file() && legacy_key.is_file() {
        let cert_pem = fs::read_to_string(legacy_cert)
            .map_err(|error| format!("无法读取旧版 CA 证书：{error}"))?;
        let key_pem = String::from_utf8(connection_file::read(&legacy_key)?)
            .map_err(|_| "旧版 CA 私钥格式有误")?;
        let id = ca_id(cert_pem.as_bytes())?;
        library
            .entry(id)
            .or_insert(CaMaterial { cert_pem, key_pem });
    }
    Ok(library)
}

pub(crate) fn write_ca_library(data_dir: &Path, library: &CaLibrary) -> Result<(), String> {
    let content =
        serde_json::to_vec(library).map_err(|error| format!("无法序列化本地 CA 库：{error}"))?;
    write_ca_library_contents(data_dir, &content)
}

pub(crate) fn write_ca_library_contents(data_dir: &Path, content: &[u8]) -> Result<(), String> {
    fs::create_dir_all(data_dir.join(CA_DIR))
        .map_err(|error| format!("无法创建 CA 目录：{error}"))?;
    connection_file::write_in(data_dir, &data_dir.join(CA_LIBRARY_PATH), content)
}

fn add_ca(app: &AppHandle, ca: CaMaterial) -> Result<CaStatus, String> {
    let id = validated_ca_id(&ca)?;
    let data_dir = ensure_data_dir(app)?;
    let _lock = connection_file::lock_writes(&data_dir)?;
    let mut library = load_ca_library(&data_dir)?;
    let status = ca_status(&id, &ca)?;
    if !library.contains_key(&id) {
        library.insert(id, ca);
        write_ca_library(&data_dir, &library)?;
        let _ = app.emit(CA_LIBRARY_CHANGED, ());
        crate::config_sync::changed(app);
    }
    Ok(status)
}

pub(super) fn read_ca_material(app: &AppHandle, id: Option<&str>) -> Result<CaMaterial, String> {
    let data_dir = ensure_data_dir(app)?;
    let mut library = load_ca_library(&data_dir)?;
    if let Some(id) = id {
        return library
            .remove(id)
            .ok_or_else(|| "本机没有对应的 CA，请先同步或导入 CA".into());
    }
    match library.len() {
        0 => Err("请先生成或导入本地 CA".into()),
        1 => Ok(library.pop_first().expect("one CA").1),
        _ => Err("请选择要使用的本地 CA".into()),
    }
}

pub(super) fn ca_id(cert_pem: &[u8]) -> Result<String, String> {
    let (_, pem) = parse_x509_pem(cert_pem).map_err(|_| "无法解析 CA 证书 PEM")?;
    Ok(hex::encode(Sha256::digest(&pem.contents)))
}

pub(crate) fn validated_ca_id(ca: &CaMaterial) -> Result<String, String> {
    let (_, pem) = parse_x509_pem(ca.cert_pem.as_bytes()).map_err(|_| "无法解析 CA 证书 PEM")?;
    let cert = pem.parse_x509().map_err(|_| "无法解析 CA 证书")?;
    let is_ca = cert
        .basic_constraints()
        .map_err(|_| "CA 证书的基本约束无效")?
        .is_some_and(|constraints| constraints.value.ca);
    if !is_ca {
        return Err("导入的证书未被标记为 CA".into());
    }
    let ca_key = KeyPair::from_pem(&ca.key_pem)
        .map_err(|error| format!("Could not parse CA key: {error}"))?;
    if ca_key.der_bytes() != cert.public_key().subject_public_key.data.as_ref() {
        return Err("CA 私钥与证书不匹配".into());
    }
    Issuer::from_ca_cert_pem(&ca.cert_pem, ca_key)
        .map_err(|error| format!("Could not parse CA certificate: {error}"))?;
    Ok(hex::encode(Sha256::digest(&pem.contents)))
}

pub(super) fn sign_csr_with_ca(
    csr_pem: &str,
    ca_cert_pem: &str,
    ca_key_pem: &str,
) -> Result<String, String> {
    let ca_key = KeyPair::from_pem(ca_key_pem)
        .map_err(|error| format!("Could not parse CA key: {error}"))?;
    let issuer = Issuer::from_ca_cert_pem(ca_cert_pem, ca_key)
        .map_err(|error| format!("Could not parse CA certificate: {error}"))?;
    let mut csr = CertificateSigningRequestParams::from_pem(csr_pem)
        .map_err(|error| format!("Could not parse CSR: {error}"))?;
    csr.params.is_ca = IsCa::ExplicitNoCa;
    csr.params.key_usages = vec![
        KeyUsagePurpose::DigitalSignature,
        KeyUsagePurpose::KeyEncipherment,
    ];
    csr.params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    let (not_before, not_after) = certificate_validity(SERVER_CERT_VALIDITY);
    csr.params.not_before = not_before;
    csr.params.not_after = not_after;
    let cert = csr
        .signed_by(&issuer)
        .map_err(|error| format!("Could not sign certificate: {error}"))?;
    Ok(cert.pem())
}

fn certificate_validity(validity: Duration) -> (OffsetDateTime, OffsetDateTime) {
    let now = OffsetDateTime::now_utc();
    (now - CERT_CLOCK_SKEW, now + validity)
}

pub(super) fn cert_not_after_timestamp(cert_pem: &str) -> Option<u64> {
    let (_, pem) = parse_x509_pem(cert_pem.as_bytes()).ok()?;
    let cert = pem.parse_x509().ok()?;
    u64::try_from(cert.validity().not_after.timestamp()).ok()
}

fn ca_status(id: &str, ca: &CaMaterial) -> Result<CaStatus, String> {
    let (_, pem) = parse_x509_pem(ca.cert_pem.as_bytes()).map_err(|_| "无法解析 CA 证书 PEM")?;
    let cert = pem.parse_x509().map_err(|_| "无法解析 CA 证书")?;
    let common_name = cert
        .subject()
        .iter_common_name()
        .next()
        .and_then(|attribute| attribute.as_str().ok())
        .filter(|name| !name.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| cert.subject().to_string());
    Ok(CaStatus {
        id: id.to_owned(),
        common_name,
        fingerprint_sha256: trust_fingerprint(&ca.cert_pem),
    })
}

fn trust_fingerprint(cert_pem: &str) -> String {
    hex::encode(Sha256::digest(cert_pem.as_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_encrypts_both_ca_formats_and_preserves_signing_keys() {
        let root =
            std::env::temp_dir().join(format!("starssh-ca-migration-{}", uuid::Uuid::new_v4()));
        let inactive = root.join("_sync_profiles").join("a".repeat(64));
        fs::create_dir_all(root.join(CA_DIR)).unwrap();
        fs::create_dir_all(inactive.join(CA_DIR)).unwrap();
        let modern = generate_ca_material("Library CA").unwrap();
        let legacy = generate_ca_material("Legacy CA").unwrap();
        let modern_id = validated_ca_id(&modern).unwrap();
        let legacy_id = validated_ca_id(&legacy).unwrap();
        let library_path = root.join(CA_LIBRARY_PATH);
        let legacy_path = root.join(LEGACY_CA_KEY_PATH);
        let cert_path = root.join(LEGACY_CA_CERT_PATH);
        let library = CaLibrary::from([(modern_id.clone(), modern.clone())]);
        fs::write(&library_path, serde_json::to_vec(&library).unwrap()).unwrap();
        fs::write(&legacy_path, &legacy.key_pem).unwrap();
        fs::write(&cert_path, &legacy.cert_pem).unwrap();
        let inactive_key = inactive.join(LEGACY_CA_KEY_PATH);
        fs::write(&inactive_key, &legacy.key_pem).unwrap();

        crate::config_sync::migrate_ca_libraries_at_start(&root).unwrap();
        let files = [library_path, legacy_path, inactive_key];
        let ciphertext = files.each_ref().map(|path| fs::read(path).unwrap());
        for encrypted in &ciphertext {
            assert!(connection_file::is_encrypted(encrypted));
            assert!(!encrypted.windows(11).any(|window| window == b"PRIVATE KEY"));
        }
        assert!(connection_file::read(&files[2]).unwrap() == legacy.key_pem.as_bytes());
        assert_eq!(fs::read_to_string(cert_path).unwrap(), legacy.cert_pem);

        crate::config_sync::migrate_ca_libraries_at_start(&root).unwrap();
        assert_eq!(
            files.each_ref().map(|path| fs::read(path).unwrap()),
            ciphertext
        );
        let restored = load_ca_library(&root).unwrap();
        assert_eq!(restored.len(), 2);
        let key = KeyPair::generate().unwrap();
        let csr = CertificateParams::new(vec!["example.test".into()])
            .unwrap()
            .serialize_request(&key)
            .unwrap()
            .pem()
            .unwrap();
        for id in [modern_id, legacy_id] {
            let ca = &restored[&id];
            let signed = sign_csr_with_ca(&csr, &ca.cert_pem, &ca.key_pem).unwrap();
            let (_, signed) = parse_x509_pem(signed.as_bytes()).unwrap();
            let signed = signed.parse_x509().unwrap();
            let (_, issuer) = parse_x509_pem(ca.cert_pem.as_bytes()).unwrap();
            let issuer = issuer.parse_x509().unwrap();
            assert_eq!(signed.issuer(), issuer.subject());
            ring::signature::UnparsedPublicKey::new(
                &ring::signature::ECDSA_P256_SHA256_ASN1,
                issuer.public_key().subject_public_key.data.as_ref(),
            )
            .verify(
                signed.tbs_certificate.as_ref(),
                signed.signature_value.data.as_ref(),
            )
            .unwrap();
        }
        fs::remove_dir_all(root).unwrap();
    }
}
