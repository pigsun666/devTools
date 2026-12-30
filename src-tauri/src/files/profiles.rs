use super::{
    decode, file_error, read_limited, write_file, AsyncFileDialog, Result, Value, MAX_INPUT,
};
use serde_json::json;
use std::io::Write;

// Keep the version 1 Electron interchange format. Both directions use the same
// allow-list. In particular, a newer credential field cannot leak by default.
const PORTABLE: &[&str] = &[
    "name",
    "group",
    "environment",
    "host",
    "port",
    "username",
    "database",
    "tls",
    "ca",
    "servername",
    "ssh",
    "sshHost",
    "sshPort",
    "sshUsername",
    "sshHostKey",
    "visibleDatabases",
    "autoOpenDatabases",
];

fn is_text(value: &Value, max: usize) -> bool {
    value.as_str().is_some_and(|s| {
        !s.contains('\0')
            && s.encode_utf16().count() <= max
            && !(s.contains("-----BEGIN ") && s.contains("PRIVATE KEY-----"))
    })
}

pub(super) fn portable(source: &Value) -> Result<Value> {
    if !source.is_object() {
        return Err("连接配置格式无效。".into());
    }
    let mut result = json!({});
    for &field in PORTABLE {
        let Some(v) = source.get(field) else { continue };
        let valid = match field {
            "tls" | "ssh" => v.is_boolean(),
            "port" | "sshPort" => v.as_u64().is_some_and(|n| (1..=65535).contains(&n)),
            "environment" => matches!(v.as_str(), Some("development" | "test" | "production")),
            "name" | "group" => is_text(v, 160),
            "host" | "servername" | "sshHost" => {
                is_text(v, 253)
                    && v.as_str()
                        .unwrap()
                        .trim()
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_.:%-".contains(&b))
            }
            "ca" => is_text(v, 512_000),
            "visibleDatabases" | "autoOpenDatabases" => {
                let limit = if field == "visibleDatabases" { 200 } else { 20 };
                v.as_array().is_some_and(|dbs| {
                    dbs.len() <= limit && dbs.iter().all(|db| db != "" && is_text(db, 255))
                })
            }
            _ => is_text(v, 10_000),
        };
        if !valid {
            return Err(format!("连接配置字段无效：{field}。"));
        }
        result[field] = v.clone();
    }
    Ok(result)
}

fn serialize(profiles: &[Value]) -> Result<Vec<u8>> {
    let entries = profiles
        .iter()
        .filter(|p| p["tool"] == "postgres")
        .map(portable)
        .collect::<Result<Vec<_>>>()?;
    if entries.len() > 500 {
        return Err("连接配置文件最多包含 500 个连接。".into());
    }
    let bytes = serde_json::to_vec_pretty(&json!({"version": 1, "profiles": entries}))
        .map_err(file_error)?;
    if bytes.len() as u64 > MAX_INPUT {
        return Err("连接配置文件超过 8 MiB。".into());
    }
    Ok(bytes)
}

fn parse(input: &str) -> Result<Value> {
    let invalid = "无法读取连接配置文件，请选择有效的 JSON 导出文件。";
    let data: Value = serde_json::from_str(input).map_err(|_| invalid)?;
    if data["version"] != 1 {
        return Err(invalid.into());
    }
    let entries = data["profiles"]
        .as_array()
        .filter(|list| list.len() <= 500)
        .ok_or(invalid)?;
    let mut profiles = Vec::with_capacity(entries.len());
    for entry in entries {
        let mut profile = json!({
            "id":"", "tool":"postgres", "name":"", "group":"默认", "environment":"development",
            "host":"localhost", "port":5432, "username":"", "password":"", "database":"",
            "tls":false, "ca":"", "cert":"", "key":"", "keyPassphrase":"", "servername":"",
            "ssh":false, "sshHost":"", "sshPort":22, "sshUsername":"", "sshPassword":"",
            "sshPrivateKey":"", "sshKeyPassphrase":"", "sshHostKey":"",
            "redisCluster":false, "kafkaMechanism":"", "registryUrl":"", "registryUsername":"", "registryPassword":""
        });
        for (key, value) in portable(entry)?.as_object().unwrap() {
            profile[key] = value.clone();
        }
        for key in ["name", "group", "host", "sshHost", "servername"] {
            profile[key] = profile[key].as_str().unwrap().trim().into();
        }
        if profile["name"] == "" {
            return Err("导入的连接缺少名称。".into());
        }
        if profile["host"] == "" {
            return Err("请输入有效的主机名或 IP。".into());
        }
        profiles.push(profile);
    }
    Ok(Value::Array(profiles))
}

pub async fn export_connections(profiles: &[Value]) -> Result<Value> {
    let bytes = serialize(profiles)?;
    let Some(file) = super::save_dialog()
        .set_file_name("postgres-connections.json")
        .add_filter("连接配置", &["json"])
        .save_file()
        .await
    else {
        return Ok(false.into());
    };
    let path = file.path().to_owned();
    tokio::task::spawn_blocking(move || write_file(path, |out| out.write_all(&bytes)))
        .await
        .map_err(file_error)??;
    Ok(true.into())
}

pub async fn import_connections() -> Result<Value> {
    let Some(file) = AsyncFileDialog::new()
        .add_filter("连接配置", &["json"])
        .pick_file()
        .await
    else {
        return Ok(json!([]));
    };
    let path = file.path().to_owned();
    tokio::task::spawn_blocking(move || parse(&decode(&read_limited(&path)?, "utf-8")?))
        .await
        .map_err(file_error)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_one_never_copies_secrets_ids_or_other_tools() -> Result<()> {
        let profile = json!({
            "name":" test ", "tool":"postgres", "id":"secret", "password":"secret", "cert":"secret",
            "key":"secret", "keyPassphrase":"secret", "sshPassword":"secret", "sshPrivateKey":"secret",
            "sshKeyPassphrase":"secret", "futureSecret":"secret", "lastUsed":1, "host":"db.example",
            "tls":true, "sshHostKey":"SHA256:public", "ca":"root", "visibleDatabases":["db"]
        });
        let json = String::from_utf8(serialize(&[
            profile.clone(),
            json!({"tool":"redis","name":"secret"}),
        ])?)
        .unwrap();
        assert!(!json.contains("secret"));
        let parsed = parse(&json)?;
        assert_eq!(parsed.as_array().unwrap().len(), 1);
        assert_eq!(parsed[0]["name"], "test");
        assert_eq!(parsed[0]["visibleDatabases"], json!(["db"]));
        assert_eq!(parsed[0]["sshHostKey"], "SHA256:public");
        assert_eq!(parsed[0]["ca"], "root");
        assert_eq!(parsed[0]["port"], 5432);
        let malicious = parse(&json!({"version":1,"profiles":[profile]}).to_string())?;
        assert_eq!(parsed, malicious);
        assert_eq!(malicious[0]["password"], "");
        assert_eq!(malicious[0]["id"], "");
        Ok(())
    }

    #[test]
    fn malformed_profiles_do_not_partially_import_or_smuggle_secrets() {
        let mut entry = json!({"tool":"postgres","name":"x"});
        for (key, value) in [
            ("host", json!({"password":"secret"})),
            ("ca", json!("-----BEGIN RSA PRIVATE KEY-----")),
            ("visibleDatabases", json!([{"password":"secret"}])),
            ("port", json!(0)),
        ] {
            entry[key] = value;
            assert!(serialize(&[entry.clone()]).is_err());
            assert!(
                parse(&json!({"version":1,"profiles":[{"name":"valid"},entry]}).to_string())
                    .is_err()
            );
            entry.as_object_mut().unwrap().remove(key);
        }
        assert!(parse(r#"{"version":2,"profiles":[]}"#).is_err());
        assert!(parse(r#"{"version":1,"profiles":[{"name":"  "}]}"#).is_err());
    }
}
