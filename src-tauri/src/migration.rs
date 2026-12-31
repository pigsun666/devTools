//! Electron snapshots are authenticated before parsing. Only the counts below
//! may be serialized to the renderer, never the decrypted connection records.
use crate::{files, pg::Result, service, vault::Store};
use ring::{aead, pbkdf2};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    num::NonZeroU32,
};
use uuid::Uuid;

pub const MAX_FILE_BYTES: usize = 64 * 1024 * 1024;
const MAX_STORAGE_BYTES: usize = 16 * 1024 * 1024;
const MAGIC: &[u8] = b"DTWB-MIGRATION\x01";
const HEADER_BYTES: usize = MAGIC.len() + 16 + 12;
const BAD_ARCHIVE: &str = "迁移文件格式无效或版本不支持。";
const BAD_PASSWORD: &str = "迁移口令错误或文件已损坏。";
const BAD_PROFILE: &str = "迁移文件包含无效的连接配置，请在旧版中检查。";
const BAD_QUERY: &str = "迁移文件包含无效的收藏查询，请在旧版中检查。";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Import {
    pub profiles: Vec<Value>,
    pub queries: Vec<Value>,
    pub storage: BTreeMap<String, String>,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub profiles: usize,
    pub queries: usize,
    pub skipped_profiles: usize,
    pub skipped_queries: usize,
    pub orphaned_queries: usize,
}

// The header, key derivation and trailing tag match scripts/migration/archive.cjs.
pub fn decode(bytes: &[u8], password: &str) -> Result<Import> {
    if !(12..=256).contains(&password.len()) {
        return Err("迁移口令长度须为 12 至 256 个 UTF-8 字节。".into());
    }
    if bytes.len() > MAX_FILE_BYTES
        || bytes.len() <= HEADER_BYTES + aead::AES_256_GCM.tag_len()
        || !bytes.starts_with(MAGIC)
    {
        return Err(BAD_ARCHIVE.into());
    }
    let (header, encrypted) = bytes.split_at(HEADER_BYTES);
    let (salt, nonce) = header[MAGIC.len()..].split_at(16);
    let mut derived = [0u8; 32];
    pbkdf2::derive(
        pbkdf2::PBKDF2_HMAC_SHA256,
        NonZeroU32::new(600_000).unwrap(),
        salt,
        password.as_bytes(),
        &mut derived,
    );
    let key = aead::UnboundKey::new(&aead::AES_256_GCM, &derived);
    derived.fill(0);
    let key = aead::LessSafeKey::new(key.map_err(|_| BAD_ARCHIVE)?);
    let nonce = aead::Nonce::try_assume_unique_for_key(nonce).map_err(|_| BAD_ARCHIVE)?;
    let mut buffer = encrypted.to_vec();
    let result = key
        .open_in_place(nonce, aead::Aad::from(header), &mut buffer)
        .map_err(|_| BAD_PASSWORD)
        .and_then(|plain| serde_json::from_slice::<Import>(plain).map_err(|_| BAD_ARCHIVE));
    buffer.fill(0);
    let mut source = result?;
    source.prepare()?;
    Ok(source)
}

impl Import {
    fn prepare(&mut self) -> Result<()> {
        let mut remaining = MAX_STORAGE_BYTES;
        for (key, value) in &self.storage {
            if key.len() > 4096
                || !(matches!(
                    key.as_str(),
                    "devtools.layout.v2" | "devtools.appearance.theme"
                ) || key.starts_with("devtools.queryDrafts.v2:")
                    || key.starts_with("devtools.queryDrafts.v3:")
                    || key.starts_with("devtools.queryHistory.v3:"))
            {
                return Err("迁移文件包含不支持的界面数据。".into());
            }
            remaining = remaining
                .checked_sub(key.len() + value.len())
                .ok_or("迁移文件中的界面数据超过 16 MiB。")?;
        }
        for profile in &mut self.profiles {
            prepare_profile(profile)?;
        }
        if self.queries.len() > 500 {
            return Err(BAD_QUERY.into());
        }
        for query in &self.queries {
            validate_query(query)?;
        }
        Ok(())
    }
}

fn id(value: &Value) -> Result<&str> {
    value
        .as_str()
        .filter(|s| s.len() == 36 && Uuid::try_parse(s).is_ok())
        .ok_or_else(|| "迁移文件包含无效的记录标识。".into())
}

// Legacy versions predate some fields. Fill in the old blankConnection defaults
// while retaining the original UUID, passwords and production protections.
fn prepare_profile(value: &mut Value) -> Result<()> {
    id(&value["id"])?;
    let mut defaults = json!({
        "group":"默认", "environment":"development", "username":"", "password":"",
        "database": if value["tool"] == "postgres" { "" } else { "0" },
        "tls":false, "ca":"", "cert":"", "key":"", "keyPassphrase":"", "servername":"",
        "ssh":false, "sshHost":"", "sshPort":22, "sshUsername":"", "sshPassword":"",
        "sshPrivateKey":"", "sshKeyPassphrase":"", "sshHostKey":"", "redisCluster":false,
        "kafkaMechanism":"", "registryUrl":"", "registryUsername":"", "registryPassword":""
    });
    let fields = value.as_object_mut().ok_or(BAD_PROFILE)?;
    let defaults = defaults.as_object_mut().unwrap();
    // Like Electron's parseConnection, discard fields outside the Connection contract.
    fields.retain(|key, _| {
        defaults.contains_key(key)
            || matches!(
                key.as_str(),
                "id" | "tool"
                    | "name"
                    | "host"
                    | "port"
                    | "lastUsed"
                    | "kafkaTimeout"
                    | "visibleDatabases"
                    | "autoOpenDatabases"
            )
    });
    defaults.append(fields);
    std::mem::swap(fields, defaults);
    for field in ["name", "group", "host", "sshHost", "servername"] {
        let text = value[field].as_str().ok_or(BAD_PROFILE)?;
        value[field] = text.trim().into();
    }
    service::normalize(value);
    if value["name"] == ""
        || !value["redisCluster"].is_boolean()
        || !matches!(
            value["kafkaMechanism"].as_str(),
            Some("" | "plain" | "scram-sha-256" | "scram-sha-512")
        )
        || value.get("lastUsed").is_some_and(|v| !v.is_u64())
        || value
            .get("kafkaTimeout")
            .is_some_and(|v| !v.as_u64().is_some_and(|n| (5..=300).contains(&n)))
        || service::validate(value).is_err()
        || files::check_profile_fields(value).is_err()
        || crate::kafka::registry::validate(value).is_err()
    {
        return Err(BAD_PROFILE.into());
    }
    Ok(())
}

fn validate_query(value: &Value) -> Result<()> {
    id(&value["id"])?;
    id(&value["connectionId"])?;
    for (field, max) in [("name", 160), ("database", 255), ("sql", 500_000)] {
        let text = value[field].as_str().ok_or(BAD_QUERY)?;
        if text.is_empty()
            || text.contains('\0')
            || text.encode_utf16().count() > max
            || (field == "name" && text.trim().is_empty())
        {
            return Err(BAD_QUERY.into());
        }
    }
    if !value["updatedAt"].is_u64() || value.as_object().is_none_or(|obj| obj.len() != 6) {
        return Err(BAD_QUERY.into());
    }
    Ok(())
}

fn same_except(a: &Value, b: &Value, timestamp: &str) -> bool {
    let (Some(left), Some(right)) = (a.as_object(), b.as_object()) else {
        return false;
    };
    left.iter()
        .all(|(key, value)| key == timestamp || right.get(key) == Some(value))
        && right
            .keys()
            .all(|key| key == timestamp || left.contains_key(key))
}

// Stage updates until every identifier and quota has been checked. A conflict
// must also stop the renderer from attaching drafts to an unrelated connection.
pub fn merge(store: &mut Store, source: &Import) -> Result<Summary> {
    let mut summary = Summary::default();
    let mut profiles = HashMap::new();
    let mut staged = Store {
        queries: store.queries.clone(),
        ..Store::default()
    };
    for profile in &source.profiles {
        let key = id(&profile["id"])?;
        if profiles.insert(key, profile).is_some() {
            return Err("迁移文件包含重复的连接标识。".into());
        }
        if let Some(old) = store.profiles.get(key) {
            if !same_except(old, profile, "lastUsed") {
                return Err("与现有连接的标识冲突，已取消迁移，未覆盖数据。".into());
            }
            summary.skipped_profiles += 1;
        } else {
            staged.profiles.insert(key.to_owned(), profile.clone());
            summary.profiles += 1;
        }
    }

    let mut seen = HashSet::new();
    for query in &source.queries {
        let key = id(&query["id"])?;
        if !seen.insert(key) {
            return Err("迁移文件包含重复的收藏查询标识。".into());
        }
        // Electron kept queries after deleting a connection. Only bind queries
        // to profiles actually present in this archive, never a local ID alone.
        let Some(profile) = profiles.get(id(&query["connectionId"])?) else {
            summary.orphaned_queries += 1;
            continue;
        };
        if profile["tool"] != "postgres" {
            return Err(BAD_QUERY.into());
        }
        if let Some(old) = staged.queries.get(key) {
            if !same_except(old, query, "updatedAt") {
                return Err("与现有收藏查询的标识冲突，已取消迁移，未覆盖数据。".into());
            }
            summary.skipped_queries += 1;
        } else {
            staged.queries.insert(key.to_owned(), query.clone());
            summary.queries += 1;
        }
    }
    staged.check_query_limits()?;
    store.profiles.append(&mut staged.profiles);
    store.queries = staged.queries;
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        path::Path,
        process::{Command, Stdio},
    };

    const PG: &str = "1397a87b-b783-4c02-ad59-fc37bea3645d";
    const REDIS: &str = "95124558-665d-47bb-81cf-dff3eb26c9a0";
    const KAFKA: &str = "72995fc1-0dd3-4bd0-a787-d1df4e4327dd";
    const QUERY: &str = "1f7732df-7f15-4265-acdc-9c779c947ccc";
    const PASSWORD: &str = " 迁移测试口令 ";

    fn fixture() -> Value {
        json!({
            "profiles": [
                {"id":PG, "tool":"postgres", "name":" 生产库 ", "host":"example.invalid", "port":5432,
                 "environment":"production", "username":"reader", "password":"test-only-password",
                 "tls":true,"cert":"test-cert","key":"test-key","keyPassphrase":"test-tls-password",
                 "autoOpenDatabases":["demo"],"visibleDatabases":["demo","other"]},
                {"id":REDIS, "tool":"redis", "name":"缓存", "host":"localhost", "port":6379, "database":"3",
                 "ssh":true, "sshHost":"tunnel.invalid", "sshUsername":"tester", "sshPrivateKey":"test-ssh-key",
                 "sshHostKey":"SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
                {"id":KAFKA, "tool":"kafka", "name":"消息", "host":"localhost", "port":9092,
                 "kafkaMechanism":"scram-sha-256", "username":"tester", "registryUrl":"https://example.invalid",
                 "registryPassword":"test-registry-password"}
            ],
            "queries":[{"id":QUERY,"connectionId":PG,"database":"demo","name":"样例","sql":"SELECT 1","updatedAt":42}],
            "storage":{"devtools.appearance.theme":"dark","devtools.layout.v2":"{}"}
        })
    }

    fn prepare(value: Value) -> Result<Import> {
        let mut source: Import = serde_json::from_value(value).map_err(|_| BAD_ARCHIVE)?;
        source.prepare()?;
        Ok(source)
    }

    #[test]
    fn opens_actual_electron_archive_and_rejects_wrong_password_or_damage() -> Result<()> {
        // Exercise the actual Node implementation. The fixture is synthetic and
        // the child receives/returns data only through pipes.
        let mut node = Command::new("node")
            .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap())
            .args([
                "-e",
                r#"
                const {seal} = require('./scripts/migration/archive.cjs');
                const [data, password] = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
                seal(data, password).then(bytes => process.stdout.write(bytes));
            "#,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("Node is required for the Electron archive test");
        serde_json::to_writer(node.stdin.take().unwrap(), &(fixture(), PASSWORD)).unwrap();
        let output = node.wait_with_output().unwrap();
        assert!(output.status.success());
        let mut bytes = output.stdout;
        let source = decode(&bytes, PASSWORD)?;
        assert_eq!(source.storage["devtools.appearance.theme"], "dark");
        assert_eq!(source.profiles[0]["environment"], "production");
        assert_eq!(source.profiles[0]["name"], "生产库");
        assert_eq!(source.profiles[0]["password"], "test-only-password");
        assert_eq!(source.profiles[0]["keyPassphrase"], "test-tls-password");
        assert_eq!(source.profiles[1]["sshPrivateKey"], "test-ssh-key");
        assert_eq!(
            source.profiles[2]["registryPassword"],
            "test-registry-password"
        );
        assert_eq!(source.profiles[2]["kafkaTimeout"], 30);
        assert_eq!(
            decode(&bytes, PASSWORD.trim()).err().as_deref(),
            Some(BAD_PASSWORD)
        );
        *bytes.last_mut().unwrap() ^= 1;
        assert_eq!(
            decode(&bytes, PASSWORD).err().as_deref(),
            Some(BAD_PASSWORD)
        );
        bytes[MAGIC.len() - 1] = 2;
        assert_eq!(decode(&bytes, PASSWORD).err().as_deref(), Some(BAD_ARCHIVE));
        assert!(decode(&bytes[..8], PASSWORD).is_err());
        assert!(decode(&bytes, "too short").is_err());
        Ok(())
    }

    #[test]
    fn retains_ids_and_associations_without_overwriting_existing_timestamps() -> Result<()> {
        let source = prepare(fixture())?;
        let mut store = Store::default();
        let first = merge(&mut store, &source)?;
        assert_eq!(
            serde_json::to_value(first).unwrap(),
            json!({
                "profiles":3, "queries":1, "skippedProfiles":0, "skippedQueries":0, "orphanedQueries":0
            })
        );
        assert_eq!(store.profiles[PG]["autoOpenDatabases"], json!(["demo"]));
        assert_eq!(store.queries[QUERY]["connectionId"], PG);
        assert_eq!(store.queries[QUERY]["database"], "demo");
        store.profiles.get_mut(PG).unwrap()["lastUsed"] = json!(100);
        store.queries.get_mut(QUERY).unwrap()["updatedAt"] = json!(101);
        let second = merge(&mut store, &source)?;
        assert_eq!(
            second,
            Summary {
                skipped_profiles: 3,
                skipped_queries: 1,
                ..Summary::default()
            }
        );
        assert_eq!(store.profiles[PG]["lastUsed"], 100);
        assert_eq!(store.queries[QUERY]["updatedAt"], 101);
        Ok(())
    }

    #[test]
    fn conflicts_duplicates_and_wrong_tool_never_commit_partial_results() -> Result<()> {
        let mut store = Store::default();
        let mut source = prepare(fixture())?;
        let mut other = source.queries[0].clone();
        other["sql"] = json!("SELECT 2");
        store.queries.insert(QUERY.into(), other);
        assert!(merge(&mut store, &source).is_err());
        assert!(store.profiles.is_empty());
        assert_eq!(store.queries[QUERY]["sql"], "SELECT 2");
        store.queries.clear();
        let mut old = source.profiles[2].clone();
        old["password"] = json!("another-password");
        store.profiles.insert(KAFKA.into(), old);
        assert!(merge(&mut store, &source).is_err());
        assert_eq!(store.profiles.len(), 1);
        assert_eq!(store.profiles[KAFKA]["password"], "another-password");
        store.profiles.clear();
        source.profiles.push(source.profiles[0].clone());
        assert!(merge(&mut store, &source).is_err());
        source.profiles.pop();
        source.queries.push(source.queries[0].clone());
        assert!(merge(&mut store, &source).is_err());
        source.queries.pop();
        source.queries[0]["connectionId"] = json!(REDIS);
        assert!(merge(&mut store, &source).is_err());
        assert!(store.queries.is_empty() && store.profiles.is_empty());
        Ok(())
    }

    #[test]
    fn deleted_connection_never_links_to_a_local_profile_by_chance() -> Result<()> {
        let mut store = Store::default();
        let mut source = prepare(fixture())?;
        let mut local = source.profiles.remove(0);
        local["host"] = json!("different.invalid");
        store.profiles.insert(PG.into(), local);
        let summary = merge(&mut store, &source)?;
        assert_eq!(summary.orphaned_queries, 1);
        assert!(store.queries.is_empty());
        Ok(())
    }

    #[test]
    fn invalid_fields_and_unrelated_storage_are_rejected_without_disclosing_data() {
        for (path, value) in [
            ("/profiles/0/id", json!("invalid")),
            ("/profiles/0/environment", json!("unknown")),
            ("/profiles/0/port", json!(0)),
            ("/profiles/0/key", json!("")),
            ("/profiles/1/sshHostKey", json!("")),
            (
                "/profiles/2/registryUrl",
                json!("https://user:secret@host.invalid"),
            ),
            ("/queries/0/name", json!("  ")),
            ("/queries/0/sql", json!("")),
            ("/queries/0/updatedAt", json!(-1)),
            ("/storage", json!({"arbitrary":"secret"})),
            (
                "/storage/devtools.layout.v2",
                json!("a".repeat(MAX_STORAGE_BYTES)),
            ),
        ] {
            let mut invalid = fixture();
            *invalid.pointer_mut(path).unwrap() = value;
            let error = prepare(invalid).err().expect("invalid snapshot");
            assert!(!error.contains("secret") && !error.contains("test-only-password"));
        }
    }

    #[test]
    fn combined_query_quota_failure_leaves_both_maps_intact() -> Result<()> {
        let mut store = Store::default();
        let source = prepare(fixture())?;
        for _ in 0..500 {
            let mut query = source.queries[0].clone();
            let key = Uuid::new_v4().to_string();
            query["id"] = json!(key);
            store.queries.insert(key, query);
        }
        assert!(merge(&mut store, &source).is_err());
        assert!(store.profiles.is_empty());
        assert_eq!(store.queries.len(), 500);
        Ok(())
    }
}
