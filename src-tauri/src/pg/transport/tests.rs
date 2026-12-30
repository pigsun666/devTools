use super::*;
use serde_json::json;
use std::{
    io::{BufRead, BufReader},
    process::{Command, Stdio},
};

#[test]
fn remote_profiles_require_valid_endpoints_and_explicit_transport() {
    let profile = json!({
        "tool": "postgres", "username": "app", "host": "db.example.test", "port": 5432,
        "tls": true, "ssh": true, "sshUsername": "app", "sshHost": "bastion.example.test",
        "sshPort": 22, "sshHostKey": format!("SHA256:{}", "A".repeat(43)),
    });
    validate_profile(&profile).unwrap();
    for (key, val) in [
        ("host", json!("db/path")),
        ("host", json!("postgres://user@host")),
        ("servername", json!("invalid name")),
        ("sshHost", json!("")),
        ("sshPort", json!(65536)),
        ("sshHostKey", json!("SHA256:wrong")),
        ("sshUsername", json!(" ")),
        ("ssh", json!("true")),
        ("tls", Value::Null),
        ("cert", json!("unpaired certificate")),
        ("key", json!("unpaired key")),
        ("keyPassphrase", json!("null\0byte")),
        ("ca", json!(1234)),
    ] {
        let mut bad = profile.clone();
        bad[key] = val;
        assert!(validate_profile(&bad).is_err(), "{key}");
    }
}

async fn check_query(client: &Client) {
    let row = client.query_one("SELECT 42", &[]).await.unwrap();
    assert_eq!(row.get::<_, i32>(0), 42);
}

#[tokio::test]
#[ignore = "requires scripts/pg-fixture.sh, PG_TEST_PORT, Node with ssh2 and openssl"]
async fn ssh_tls_and_cancel() {
    let port: u16 = std::env::var("PG_TEST_PORT").unwrap().parse().unwrap();
    let mut server = Command::new("node")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../scripts/test-pg-transport.mjs"
        ))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(server.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let profile: Value = serde_json::from_str(&line).unwrap();

    let mut bad = profile.clone();
    bad["sshHostKey"] = json!(format!("SHA256:{}", "A".repeat(43)));
    assert!(connect(&bad, None)
        .await
        .err()
        .unwrap()
        .contains("指纹不匹配"));

    let mut direct = profile.clone();
    direct["ssh"] = json!(false);
    direct["host"] = json!("127.0.0.1");
    direct["servername"] = json!("");
    check_query(&connect(&direct, None).await.unwrap()).await;
    for (key, val) in [
        ("servername", json!("wrong.example.test")),
        ("keyPassphrase", json!("incorrect")),
        ("ca", json!("invalid certificate")),
        ("port", json!(port)), // TLS required, even if the server offers only plaintext
    ] {
        let mut invalid = direct.clone();
        invalid[key] = val;
        assert!(connect(&invalid, None).await.is_err(), "{key}");
    }
    direct["key"] = json!("");
    direct["cert"] = json!("");
    assert!(
        connect(&direct, None).await.is_err(),
        "mTLS is mandatory on the test proxy"
    );

    let mut password = profile.clone();
    password["sshPrivateKey"] = json!("");
    password["sshPassword"] = json!("test-password");
    password["tls"] = json!(false);
    password["port"] = json!(port);
    check_query(&connect(&password, None).await.unwrap()).await;

    let client = connect(&profile, None).await.unwrap();
    let token = client.cancel_token();
    let (query, cancellation) = tokio::join!(
        timeout(
            Duration::from_secs(6),
            client.batch_execute("SELECT pg_sleep(12)")
        ),
        async {
            tokio::time::sleep(Duration::from_millis(200)).await;
            cancel(&profile, token).await
        }
    );
    cancellation.unwrap();
    let err = query.expect("cancellation timed out").unwrap_err();
    assert_eq!(err.code().unwrap().code(), "57014");
    check_query(&client).await;
    drop(client);
    // Give the driver a chance to send Terminate before blocking on the child.
    tokio::task::yield_now().await;
    let result = tokio::task::spawn_blocking(move || server.wait())
        .await
        .unwrap()
        .unwrap();
    assert!(result.success());
}
