use super::{field, hostname, port, Result, Stream};
use base64::{engine::general_purpose::STANDARD_NO_PAD, Engine};
use russh::{
    client,
    keys::{self, HashAlg, PrivateKeyWithHashAlg},
};
use serde_json::Value;
use std::{sync::Arc, time::Duration};

pub(super) fn fingerprint(value: &Value) -> Result<[u8; 32]> {
    let input = field(value, "sshHostKey").trim();
    let input = input.strip_suffix('=').unwrap_or(input);
    input
        .strip_prefix("SHA256:")
        .and_then(|s| STANDARD_NO_PAD.decode(s).ok())
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or_else(|| "请填写 SSH 服务器的 SHA256 主机指纹。".into())
}

struct HostKey([u8; 32]);

impl client::Handler for HostKey {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        key: &keys::PublicKey,
    ) -> std::result::Result<bool, Self::Error> {
        let actual = key.fingerprint(HashAlg::Sha256);
        Ok(openssl::memcmp::eq(&self.0, actual.as_bytes()))
    }
}

fn decode_identity(key: &str, password: &str) -> Result<keys::PrivateKey> {
    let invalid = "无法读取 SSH 私钥，请检查私钥和口令。";
    let passphrase = (!password.is_empty()).then_some(password);
    if key.contains("-----BEGIN OPENSSH PRIVATE KEY-----")
        || key.trim_start().starts_with("PuTTY-User-Key-File-")
    {
        return keys::decode_secret_key(key, passphrase).map_err(|_| invalid.into());
    }
    // Traditional PEM may use encryption variants outside russh's parser.
    // Let OpenSSL decrypt PKCS#1, SEC1 and PKCS#8 before parsing the identity.
    let der =
        openssl::pkey::PKey::private_key_from_pem_passphrase(key.as_bytes(), password.as_bytes())
            .and_then(|private| private.private_key_to_pkcs8())
            .map_err(|_| invalid)?;
    keys::pkcs8::decode_pkcs8(&der, None).map_err(|_| invalid.into())
}

pub(super) async fn open(value: &Value, host: String, target_port: u16) -> Result<Stream> {
    let expected = HostKey(fingerprint(value)?);
    let config = client::Config {
        keepalive_interval: Some(Duration::from_secs(15)),
        keepalive_max: 3,
        inactivity_timeout: Some(Duration::from_secs(75)),
        nodelay: true,
        ..Default::default()
    };
    let endpoint = (
        hostname(value, "sshHost")?.to_owned(),
        port(value, "sshPort")?,
    );
    let mut session = client::connect(Arc::new(config), endpoint, expected)
        .await
        .map_err(|error| match error {
            russh::Error::UnknownKey => "SSH 主机指纹不匹配。".into(),
            _ => format!("SSH 连接失败：{error}"),
        })?;

    let user = field(value, "sshUsername").to_owned();
    let password = field(value, "sshPassword").to_owned();
    let key = field(value, "sshPrivateKey");
    let mut authenticated = false;
    if !key.is_empty() {
        let key = key.to_owned();
        let passphrase = field(value, "sshKeyPassphrase").to_owned();
        let key = tokio::task::spawn_blocking(move || decode_identity(&key, &passphrase))
            .await
            .map_err(|_| "无法读取 SSH 私钥。")??;
        let hash = if matches!(key.algorithm(), keys::Algorithm::Rsa { .. }) {
            session
                .best_supported_rsa_hash()
                .await
                .map_err(|_| "SSH 签名算法协商失败。")?
                .unwrap_or(Some(HashAlg::Sha256))
        } else {
            None
        };
        let identity = PrivateKeyWithHashAlg::new(Arc::new(key), hash);
        authenticated = session
            .authenticate_publickey(user.to_owned(), identity)
            .await
            .map_err(|_| "SSH 私钥认证失败。")?
            .success();
    }
    if !authenticated && !password.is_empty() {
        authenticated = session
            .authenticate_password(user, password)
            .await
            .map_err(|_| "SSH 密码认证失败。")?
            .success();
    }
    if !authenticated {
        return Err("SSH 认证失败，请检查用户名、密码或私钥。".into());
    }

    // Only the gateway resolves the destination. ChannelStream owns a session
    // sender and closes its channel on drop, also on failed TLS/startup.
    let channel = session
        .channel_open_direct_tcpip(host, u32::from(target_port), "127.0.0.1".to_owned(), 0)
        .await
        .map_err(|e| format!("SSH 转发失败：{e}"))?;
    Ok(Stream::new(channel.into_stream()))
}

#[test]
fn encrypted_rsa_pem_requires_the_correct_passphrase() {
    use openssl::{rsa::Rsa, symm::Cipher};
    let key = Rsa::generate(2048)
        .unwrap()
        .private_key_to_pem_passphrase(Cipher::aes_256_cbc(), b"fixture")
        .unwrap();
    let key = std::str::from_utf8(&key).unwrap();
    assert!(decode_identity(key, "fixture").is_ok());
    assert!(decode_identity(key, "incorrect").is_err());
}
