use super::{field, hostname, Result};
use openssl::{
    pkey::PKey,
    ssl::{SslConnector, SslMethod},
    x509::{store::X509StoreBuilder, X509},
};
use postgres_openssl::TlsConnector;
use serde_json::Value;

fn trusted_certs(ca: &str) -> Result<Vec<X509>> {
    if ca.is_empty() {
        // The bundled OpenSSL has no platform root directory on macOS or Windows.
        let roots = rustls_native_certs::load_native_certs();
        let certs: Vec<_> = roots
            .certs
            .iter()
            .filter_map(|cert| X509::from_der(cert.as_ref()).ok())
            .collect();
        if certs.is_empty() {
            return Err("无法加载系统信任的 CA 证书，请提供 CA 证书。".into());
        }
        return Ok(certs);
    }
    X509::stack_from_pem(ca.as_bytes())
        .ok()
        .filter(|chain| !chain.is_empty())
        .ok_or_else(|| "无法读取 TLS CA 证书。".into())
}

fn build(value: &Value) -> Result<openssl::ssl::ConnectConfiguration> {
    let mut builder =
        SslConnector::builder(SslMethod::tls_client()).map_err(|_| "无法初始化 TLS。")?;
    // A user-supplied CA replaces the default set. Leave peer, DNS/IP
    // verification and SNI enabled even when the socket goes through SSH.
    let mut store = X509StoreBuilder::new().map_err(|_| "无法初始化 TLS 证书库。")?;
    for cert in trusted_certs(field(value, "ca"))? {
        store.add_cert(cert).map_err(|_| "无法加载 TLS CA 证书。")?;
    }
    builder.set_cert_store(store.build());
    if !field(value, "cert").is_empty() {
        let mut chain = X509::stack_from_pem(field(value, "cert").as_bytes())
            .map_err(|_| "无法读取 TLS 客户端证书。")?
            .into_iter();
        let leaf = chain.next().ok_or("缺少 TLS 客户端证书。")?;
        builder
            .set_certificate(&leaf)
            .map_err(|_| "无效的 TLS 客户端证书。")?;
        for cert in chain {
            builder
                .add_extra_chain_cert(cert)
                .map_err(|_| "无效的 TLS 客户端证书链。")?;
        }
        let key = PKey::private_key_from_pem_passphrase(
            field(value, "key").as_bytes(),
            field(value, "keyPassphrase").as_bytes(),
        )
        .map_err(|_| "无法读取 TLS 客户端私钥，请检查私钥和口令。")?;
        builder
            .set_private_key(&key)
            .and_then(|_| builder.check_private_key())
            .map_err(|_| "TLS 客户端证书和私钥不匹配。")?;
    }
    builder
        .build()
        .configure()
        .map_err(|_| "无法配置 TLS。".to_owned())
}

pub(super) async fn config(value: &Value) -> Result<openssl::ssl::ConnectConfiguration> {
    let value = value.clone();
    tokio::task::spawn_blocking(move || build(&value))
        .await
        .map_err(|_| "无法初始化 TLS。")?
}

pub(super) async fn connector(value: &Value) -> Result<Option<TlsConnector>> {
    if value["tls"] != true {
        return Ok(None);
    }
    let name = if field(value, "servername").is_empty() {
        hostname(value, "host")?
    } else {
        hostname(value, "servername")?
    };
    Ok(Some(TlsConnector::new(config(value).await?, name)))
}
