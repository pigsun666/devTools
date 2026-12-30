//! Real loopback fixtures from scripts/native-fixtures.py. Never use the
//! workstation's default Redis port or keys from a non-test profile.
use super::Redis;
use crate::pg::Result;
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader},
    process::{Command, Stdio},
};
use uuid::Uuid;

fn profile(port_var: &str) -> Value {
    let port: u16 = std::env::var(port_var)
        .unwrap_or_else(|_| panic!("missing {port_var}"))
        .parse()
        .unwrap();
    json!({
        "tool":"redis", "host":"127.0.0.1", "port":port, "database":"0",
        "username":"", "password":"", "tls":false,"ssh":false,
        "redisCluster":port_var == "REDIS_CLUSTER_TEST_PORT"
    })
}

fn tls_profile() -> Value {
    let mut cfg = profile("REDIS_TLS_TEST_PORT");
    cfg["tls"] = json!(true);
    cfg["ca"] = json!(std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../.cache/native-fixtures/ca.pem"
    ))
    .unwrap());
    cfg["username"] = json!("fixture");
    cfg["password"] = json!("native-fixture-pass");
    cfg
}

async fn call(redis: &Redis, action: &str, input: Value) -> Result<Value> {
    redis.run(action, &input, false).await
}

async fn command(redis: &Redis, args: Value) -> Result<Value> {
    Ok(call(redis, "command", json!({"args":args})).await?["result"].take())
}

#[tokio::test]
#[ignore = "requires REDIS_TEST_PORT and scripts/native-fixtures.py"]
async fn five_types_preserve_expiration_and_enforce_saves() -> Result<()> {
    let redis = Redis::connect(&profile("REDIS_TEST_PORT")).await?;
    let id = Uuid::new_v4();
    for (kind, value, replacement) in [
        ("string", json!("{\"hello\":\"世界\"}"), json!("changed")),
        ("list", json!(["one", "two"]), json!(["three"])),
        ("set", json!(["one"]), json!(["two"])),
        ("hash", json!([["a", "1"]]), json!([["a", "2"]])),
        ("zset", json!([["a", "1.5"]]), json!([["b", "3"]])),
    ] {
        let key = format!("redis-test:{id}:{kind}");
        let get = json!({"key":key});
        let create = json!({"key":key,"type":kind,"value":value,"create":true});
        let edit = json!({"key":key,"type":kind,"value":replacement,"create":false});
        call(&redis, "save", create.clone()).await?;
        assert!(call(&redis, "save", create)
            .await
            .unwrap_err()
            .contains("已存在"));
        let before = redis.run("get", &get, true).await?;
        assert_eq!(before["type"], kind);
        assert_eq!(before["value"], value);
        assert_eq!(before["editable"], true);
        call(&redis, "ttl", json!({"key":key,"ttl":100})).await?;
        call(&redis, "save", edit.clone()).await?;
        let after = redis.run("get", &get, true).await?;
        assert_eq!(after["value"], replacement);
        assert!((1..=100).contains(&after["ttl"].as_i64().unwrap()));
        call(&redis, "ttl", json!({"key":key,"ttl":-1})).await?;
        assert_eq!(redis.run("get", &get, true).await?["ttl"], -1);
        if kind == "string" {
            assert!(call(
                &redis,
                "save",
                json!({"key":key,"type":"list","value":["wrong"]})
            )
            .await
            .is_err());
            for (action, input) in [
                ("delete", get.clone()),
                ("save", edit.clone()),
                ("ttl", json!({"key":key,"ttl":0})),
                ("command", json!({"args":["sEt",key,"blocked"]})),
            ] {
                assert!(redis
                    .run(action, &input, true)
                    .await
                    .unwrap_err()
                    .contains("只读"));
            }
            assert_eq!(command(&redis, json!(["SELECT", "1"])).await?, "OK");
            assert_eq!(redis.run("get", &get, true).await?["value"], replacement);
            assert_eq!(
                redis
                    .run("command", &json!({"args":["GET",key]}), true)
                    .await?["result"],
                replacement
            );
            assert!(command(&redis, json!(["MULTI"])).await.is_err());
        }
        redis.run("delete", &get, false).await?;
        assert!(call(&redis, "save", edit).await.is_err());
        assert_eq!(redis.run("get", &get, true).await?["ttl"], -2);
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires REDIS_TEST_PORT and scripts/native-fixtures.py"]
async fn binary_and_oversized_previews_cannot_replace_full_values() -> Result<()> {
    let redis = Redis::connect(&profile("REDIS_TEST_PORT")).await?;
    let key = format!("redis-preview:{}", Uuid::new_v4());
    let get = json!({"key":key});
    command(&redis, json!(["SETBIT", key, "0", "1"])).await?;
    let binary = redis.run("get", &get, true).await?;
    assert_eq!(binary["value"], "[Base64] gA==");
    assert_eq!(binary["editable"], false);
    command(&redis, json!(["SET", key, "x"])).await?;
    command(&redis, json!(["SETRANGE", key, "65536", "x"])).await?;
    let large = redis.run("get", &get, true).await?;
    assert_eq!(large["truncated"], true);
    assert_eq!(large["editable"], false);
    assert!(call(
        &redis,
        "save",
        json!({"key":key,"type":"string","value":"short"})
    )
    .await
    .is_err());
    assert_eq!(command(&redis, json!(["STRLEN", key])).await?, 65537);
    redis.run("delete", &get, false).await?;
    let list = json!({"key":key,"type":"list","value":vec!["entry";200]});
    call(&redis, "save", list.clone()).await?;
    command(&redis, json!(["RPUSH", key, "extra"])).await?;
    let preview = redis.run("get", &get, true).await?;
    assert_eq!(preview["value"].as_array().unwrap().len(), 200);
    assert_eq!(preview["truncated"], true);
    assert_eq!(preview["editable"], false);
    assert!(call(&redis, "save", list).await.is_err());
    assert_eq!(command(&redis, json!(["LLEN", key])).await?, 201);
    redis.run("delete", &get, false).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires REDIS_CLUSTER_TEST_PORT and scripts/native-fixtures.py"]
async fn cluster_pages_all_primaries_and_stages_brace_keys_in_their_slot() -> Result<()> {
    let redis = Redis::connect(&profile("REDIS_CLUSTER_TEST_PORT")).await?;
    let prefix = format!("redis-cluster:{}", Uuid::new_v4());
    let mut keys: Vec<_> = (0..105).map(|i| format!("{prefix}:{i}")).collect();
    for tag in [
        "{}literal",
        "{tag}literal",
        "unterminated{brace",
        "extra}brace",
    ] {
        keys.push(format!("{prefix}:{tag}"));
    }
    for key in &keys {
        call(
            &redis,
            "save",
            json!({"key":key,"type":"hash","value":[["field","original"]]}),
        )
        .await?;
        if key.contains(['{', '}']) {
            call(
                &redis,
                "save",
                json!({"key":key,"type":"hash","value":[["field","changed"]],"create":false}),
            )
            .await?;
            assert_eq!(
                call(&redis, "get", json!({"key":key})).await?["value"],
                json!([["field", "changed"]])
            );
        }
    }
    let mut actual = Vec::new();
    let mut cursor = Value::Null;
    let mut previous = Value::Null;
    for _ in 0..100 {
        let page = redis
            .run(
                "scan",
                &json!({"pattern":format!("{prefix}:*"),"cursor":cursor}),
                true,
            )
            .await?;
        let batch = page["keys"].as_array().unwrap();
        assert!(batch.len() <= 100);
        assert_eq!(page["truncated"], false);
        actual.extend(batch.iter().map(|k| k.as_str().unwrap().to_owned()));
        cursor = page["cursor"].clone();
        if cursor.is_null() {
            break;
        }
        previous = cursor.clone();
    }
    assert!(cursor.is_null() && previous.is_string());
    assert!(call(
        &redis,
        "scan",
        json!({"pattern":format!("{prefix}:*"),"cursor":previous})
    )
    .await
    .is_err());
    keys.sort();
    actual.sort();
    assert_eq!(actual, keys);
    for key in keys {
        call(&redis, "delete", json!({"key":key})).await?;
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires REDIS_TLS_TEST_PORT and scripts/native-fixtures.py"]
async fn tls_checks_server_identity_and_acl() -> Result<()> {
    let cfg = tls_profile();
    let client = Redis::connect(&cfg).await?;
    assert_eq!(command(&client, json!(["ACL", "WHOAMI"])).await?, "fixture");
    for (field, value) in [
        ("servername", "wrong.example.test"),
        ("password", "incorrect"),
    ] {
        let mut bad = cfg.clone();
        bad[field] = json!(value);
        assert!(Redis::connect(&bad).await.is_err(), "{field}");
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires Node, REDIS_TEST_PORT, REDIS_TLS_TEST_PORT and scripts/native-fixtures.py"]
async fn ssh_pin_and_forwarding_with_and_without_tls() -> Result<()> {
    struct Gateway(std::process::Child);
    impl Drop for Gateway {
        fn drop(&mut self) {
            drop(self.0.stdin.take());
            let _ = self.0.wait();
        }
    }
    let mut gateway = Gateway(
        Command::new("node")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../scripts/test-redis-ssh.mjs"
            ))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let mut line = String::new();
    BufReader::new(gateway.0.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let ssh: serde_json::Map<String, Value> = serde_json::from_str(&line).unwrap();
    for mut cfg in [profile("REDIS_TEST_PORT"), tls_profile()] {
        cfg.as_object_mut().unwrap().extend(ssh.clone());
        if cfg["tls"] == true {
            cfg["servername"] = json!("localhost");
        } else {
            let mut bad = cfg.clone();
            bad["sshHostKey"] = json!(format!("SHA256:{}", "A".repeat(43)));
            assert!(Redis::connect(&bad).await.err().unwrap().contains("指纹"));
        }
        let client = Redis::connect(&cfg).await?;
        assert_eq!(command(&client, json!(["PING"])).await?, "PONG");
    }
    tokio::task::yield_now().await;
    let status = tokio::task::spawn_blocking(move || gateway.0.wait())
        .await
        .unwrap()
        .unwrap();
    assert!(status.success());
    Ok(())
}

#[tokio::test]
#[ignore = "requires the loopback Redis fixture"]
async fn key_management_and_diagnostics() -> Result<()> {
    let r = Redis::connect(&profile("REDIS_TEST_PORT")).await?;
    let first = format!("manage:{}", Uuid::new_v4());
    let second = format!("{first}:2");
    let renamed = format!("{first}:new");
    for k in [&first, &second] {
        call(
            &r,
            "save",
            json!({"key":k,"type":"string","value":"value","create":true}),
        )
        .await?;
    }
    for op in ["rename", "batchTtl", "batchDelete", "member"] {
        assert!(r
            .run(op, &json!({}), true)
            .await
            .unwrap_err()
            .contains("只读"));
    }
    assert!(call(&r, "rename", json!({"key":first,"newKey":second}))
        .await
        .is_err());
    assert_eq!(
        call(
            &r,
            "batchTtl",
            json!({"keys":[first,second,first],"ttl":100})
        )
        .await?["changed"],
        2
    );
    call(&r, "rename", json!({"key":first,"newKey":renamed})).await?;
    assert!(
        call(&r, "get", json!({"key":renamed})).await?["ttl"]
            .as_i64()
            .unwrap()
            > 0
    );
    assert_eq!(
        r.run("memory", &json!({"keys":[renamed,second,first]}), true)
            .await?
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert!(r.run("status", &json!({}), true).await?[0]["redis_version"].is_string());
    assert!(r.run("slowlog", &json!({}), true).await?.is_array());
    r.run("select", &json!({"database":1}), true).await?;
    assert_eq!(
        call(&r, "get", json!({"key":renamed})).await?["type"],
        "none"
    );
    assert!(
        call(&r, "delete", json!({"key":renamed,"expectedDatabase":0}))
            .await
            .is_err()
    );
    assert!(call(&r, "select", json!({"database":999999}))
        .await
        .is_err());
    assert_eq!(call(&r, "database", json!({})).await?["database"], 1);
    call(&r, "select", json!({"database":0})).await?;
    assert_eq!(
        call(&r, "batchDelete", json!({"keys":[renamed,second,first]})).await?["changed"],
        2
    );
    Ok(())
}

#[tokio::test]
#[ignore = "requires the loopback Redis fixture"]
async fn member_updates_detect_concurrent_edits_and_preserve_siblings() -> Result<()> {
    let r = Redis::connect(&profile("REDIS_TEST_PORT")).await?;
    for (kind, initial, id, before, after) in [
        ("hash", json!([["a", "1"], ["b", "2"]]), "a", "1", "3"),
        ("zset", json!([["a", "1"], ["b", "2"]]), "a", "1", "3"),
        ("list", json!(["1", "1", "end"]), "1", "1", "3"),
        ("set", json!(["1", "2"]), "1", "1", "3"),
    ] {
        let k = format!("member:{}", Uuid::new_v4());
        let get = json!({"key":k});
        call(&r, "save", json!({"key":k,"type":kind,"value":initial})).await?;
        call(&r, "ttl", json!({"key":k,"ttl":3600})).await?;
        let edit = json!({"key":k,"type":kind,"id":id,"op":"edit","old":before,"value":after});
        call(&r, "member", edit.clone()).await?;
        assert!(call(&r, "member", edit).await.is_err());
        call(&r,"member",json!({"key":k,"type":kind,"id":if kind=="set"{after}else{id},"op":"remove","old":after})).await?;
        let result = call(&r, "get", get.clone()).await?;
        assert!(result["ttl"].as_i64().unwrap() > 0);
        if kind == "list" {
            assert_eq!(result["value"], json!(["1", "end"]))
        } else {
            assert_eq!(result["total"], 1);
        }
        call(
            &r,
            "member",
            json!({"key":k,"type":kind,"id":"new","op":"add","value":"6"}),
        )
        .await?;
        call(&r, "delete", get).await?;
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires the loopback Redis fixture"]
async fn large_collection_pages_include_every_member() -> Result<()> {
    let r = Redis::connect(&profile("REDIS_TEST_PORT")).await?;
    for op in ["SADD", "HSET", "RPUSH", "ZADD"] {
        let k = format!("pages:{}", Uuid::new_v4());
        for page in 0..9 {
            let mut args = vec![op.to_owned(), k.clone()];
            for n in 0..40 {
                let id = (page * 40 + n).to_string();
                if matches!(op, "HSET" | "ZADD") {
                    args.push(id.clone());
                }
                args.push(id)
            }
            command(&r, json!(args)).await?;
        }
        let mut seen = std::collections::HashSet::new();
        let mut cursor = Value::Null;
        for _ in 0..10 {
            let page = call(&r, "get", json!({"key":k,"cursor":cursor})).await?;
            assert_eq!(page["editable"], false);
            assert_eq!(page["membersEditable"], true);
            for item in page["value"].as_array().unwrap() {
                seen.insert(if item.is_array() {
                    item[0].clone()
                } else {
                    item.clone()
                });
            }
            cursor = page["cursor"].clone();
            if cursor.is_null() {
                break;
            }
        }
        assert_eq!(seen.len(), 360, "{op}");
        call(&r, "delete", json!({"key":k})).await?;
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires the loopback Redis fixture"]
async fn command_errors_do_not_leave_a_marker_in_a_list() -> Result<()> {
    let r = Redis::connect(&profile("REDIS_TEST_PORT")).await?;
    let key = format!("restore:{}", Uuid::new_v4());
    command(&r, json!(["RPUSH", key, "first", "target", "last"])).await?;
    // Simulate a server that accepts LSET but rejects LREM at runtime.
    let script = include_str!("member.lua").replace("pcall('LREM'", "pcall('MISSING_COMMAND'");
    let failed = command(
        &r,
        json!([
            "EVAL",
            script,
            "1",
            key,
            "list",
            "remove",
            "1",
            "target",
            "",
            "temporary"
        ]),
    )
    .await;
    assert!(failed.is_err());
    assert_eq!(
        command(&r, json!(["LRANGE", key, "0", "-1"])).await?,
        json!(["first", "target", "last"])
    );
    call(&r, "delete", json!({"key":key})).await?;
    Ok(())
}
