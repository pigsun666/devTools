use super::field;
use regex::Regex;
use serde_json::Value;
use std::{fmt::Write, sync::LazyLock};

const MASK: &str = "••••";

fn encode_component(secret: &str) -> String {
    let mut result = String::with_capacity(secret.len());
    for b in secret.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            result.push(char::from(b));
        } else {
            write!(result, "%{b:02X}").unwrap();
        }
    }
    result
}

/// Keep server and proxy error details useful without returning connection
/// secrets to the renderer. Match the raw, URI and JSON forms used by Electron.
pub fn public_error(value: &Value, message: String) -> String {
    static PRIVATE_KEY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?s)-----BEGIN [^-\r\n]*PRIVATE KEY-----.*?-----END [^-\r\n]*PRIVATE KEY-----")
            .unwrap()
    });
    static URI: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(\w+://)[^\s/]*@").unwrap());
    let mut forms = Vec::new();
    for key in [
        "password",
        "sshPassword",
        "sshPrivateKey",
        "sshKeyPassphrase",
        "registryPassword",
        "key",
        "keyPassphrase",
    ] {
        let raw = field(value, key);
        if raw.is_empty() || raw.len() > message.len() {
            continue;
        }
        let json = serde_json::to_string(raw).unwrap();
        forms.extend([
            raw.to_owned(),
            encode_component(raw),
            json[1..json.len() - 1].to_owned(),
        ]);
    }
    forms.sort_unstable_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    forms.dedup();
    let message = PRIVATE_KEY.replace_all(&message, MASK);
    let mut message = URI.replace_all(&message, "$1••••@").into_owned();
    for form in forms {
        if message.contains(&form) {
            message = message.replace(&form, MASK);
        }
    }
    message.chars().take(1800).collect()
}

#[test]
fn masks_transport_secrets_and_limits_public_errors() {
    let profile = serde_json::json!({
        "password":"pa ss@密", "sshPassword":"pa ss@密-extra",
        "keyPassphrase":"secret\"\n", "sshKeyPassphrase":"sensitive",
    });
    let message = concat!(
        "pa ss@密-extra pa%20ss%40%E5%AF%86 secret\\\"\\n sensitive ",
        "postgres://user:pwd@db.example.test ",
        "-----BEGIN RSA PRIVATE KEY-----\nexample\n-----END RSA PRIVATE KEY-----"
    );
    assert_eq!(
        public_error(&profile, message.into()),
        "•••• •••• •••• •••• postgres://••••@db.example.test ••••"
    );
    assert_eq!(
        public_error(&profile, "字".repeat(2000)).chars().count(),
        1800
    );
}
