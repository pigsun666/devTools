use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use prost::Message;
use serde_json::json;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

fn document(kind: &str, schema: &str) -> Document {
    Document {
        kind: Some(kind.into()),
        schema: schema.into(),
        references: vec![],
    }
}

fn decoded(reader: &Reader, bytes: &[u8]) -> Value {
    let (_, text) = reader.decode(bytes).unwrap();
    serde_json::from_str(&text).unwrap()
}

#[test]
fn registry_addresses_keep_auth_out_of_urls() {
    for url in [
        "https://user:pass@localhost",
        "file:///Local",
        "https://localhost/#user",
        "https://localhost?token",
        "http://localhost\n",
        "localhost",
    ] {
        assert!(validate(&json!({"registryUrl":url})).is_err());
    }
    assert!(validate(&json!({"registryUrl":"https://localhost/proxy/"})).is_ok());
    assert!(validate(&json!({"registryUrl":123})).is_err());
}

#[tokio::test]
async fn missing_registry_preserves_null_and_binary_frames() {
    let reader = Registry::new(&json!({})).unwrap();
    assert_eq!(reader.message("a", None, "value").await, Value::Null);
    let binary = [0, 0, 0, 0, 2, 1, 2];
    assert_eq!(
        reader.message("a", Some(&binary), "key").await,
        raw_value(&binary)
    );
}

#[test]
fn avro_resolves_nested_references_and_rejects_extra_data() {
    let root = document(
        "AVRO",
        r#"{"type":"record","name":"Envelope","fields":[{"name":"person","type":"Person"}]}"#,
    );
    let mut person = document(
        "AVRO",
        r#"{"type":"record","name":"Person","fields":[{"name":"address","type":"Address"}]}"#,
    );
    person.references.push(Reference {
        name: "Address".into(),
        subject: "address".into(),
        version: 1,
    });
    let address = document(
        "AVRO",
        r#"{"type":"record","name":"Address","fields":[{"name":"city","type":"string"}]}"#,
    );
    let reader = Reader::compile(
        root,
        HashMap::from([("Person".into(), person), ("Address".into(), address)]),
    )
    .unwrap();
    assert_eq!(
        decoded(&reader, b"\x04LA"),
        json!({"person":{"address":{"city":"LA"}}})
    );
    assert!(reader.decode(b"\x04LA!").is_none());
    assert!(reader.decode(b"\x04L").is_none());
}

#[test]
fn protobuf_source_handles_references_nested_paths_and_builtin_types() {
    let root = document(
        "PROTOBUF",
        r#"syntax = "proto3";
        package app;
        import "item.proto";
        import "google/protobuf/timestamp.proto";
        message Event {
            message Child { Item item = 1; }
            google.protobuf.Timestamp created_at = 1;
        }"#,
    );
    let item = document(
        "PROTOBUF",
        r#"syntax = "proto3"; package app; message Item { string item_name = 1; }"#,
    );
    let reader = Reader::compile(root, HashMap::from([("item.proto".into(), item)])).unwrap();
    assert_eq!(
        decoded(&reader, b"\x04\0\0\x0a\x04\x0a\x02OK"),
        json!({"item":{"item_name":"OK"}})
    );
    assert_eq!(
        decoded(&reader, b"\0\x0a\x02\x08\x01"),
        json!({"created_at":"1970-01-01T00:00:01Z"})
    );
    for bad in [&[1][..], &[2, 2], &[2, 0x80], &[66], &[], &[0x80; 5]] {
        assert!(reader.decode(bad).is_none());
    }
    let unknown = document(
        "PROTOBUF",
        r#"syntax="proto3"; import "missing.proto"; message Foo {}"#,
    );
    assert!(Reader::compile(unknown, HashMap::new()).is_none());
}

fn response(url: &str, authenticated: bool) -> (u16, Value) {
    if !authenticated {
        return (401, json!({"error":"hidden diagnostic"}));
    }
    let value = match url {
        "/proxy/schemas/ids/1?subject=events-value" => json!({
            "schema":r#"{"type":"record","name":"Person","fields":[{"name":"address","type":"Address"}]}"#,
            "references":[{"name":"Address","subject":"city/address","version":1}]
        }),
        "/proxy/subjects/city%2Faddress/versions/1" => json!({
            "schema":r#"{"type":"record","name":"Address","fields":[{"name":"city","type":"string"}]}"#
        }),
        "/proxy/schemas/ids/2?subject=events-key" => {
            json!({"schemaType":"PROTOBUF","schema":"syntax = \"proto3\";"})
        }
        "/proxy/schemas/ids/2?subject=events-key&format=serialized" => {
            let file = protox::file::File::from_source("event.proto",
                r#"syntax="proto3";message First {string first = 1;}message Second {string second = 1;}"#).unwrap();
            json!({"schemaType":"PROTOBUF","schema":STANDARD.encode(file.file_descriptor_proto().encode_to_vec())})
        }
        "/proxy/schemas/ids/3?subject=events-value" => json!({"schemaType":"JSON","schema":"{}"}),
        _ => return (404, json!({})),
    };
    (200, value)
}

#[tokio::test]
#[ignore = "requires a local loopback listener"]
async fn basic_auth_schema_references_caching_and_binary_fallback() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut cfg = json!({"registryUrl":format!("http://{}/proxy/",listener.local_addr().unwrap()),
        "registryUsername":"tester","registryPassword":"secret"});
    let server = tokio::spawn(async move {
        for _ in 0..6 {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut data = Vec::new();
            while !data.ends_with(b"\r\n\r\n") {
                assert!(sock.read_buf(&mut data).await.unwrap() > 0);
                assert!(data.len() < 8192);
            }
            let headers = std::str::from_utf8(&data).unwrap();
            let auth = headers
                .lines()
                .any(|s| s.eq_ignore_ascii_case("Authorization: Basic dGVzdGVyOnNlY3JldA=="));
            let (code, body) = response(headers.split_whitespace().nth(1).unwrap(), auth);
            let text = body.to_string();
            let reply = format!(
                "HTTP/1.1 {code} Test\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",
                text.len()
            );
            sock.write_all(reply.as_bytes()).await.unwrap();
        }
    });
    let registry = Registry::new(&cfg).unwrap();
    for (bytes, kind, format, expected) in [
        (
            &b"\0\0\0\0\x01\x04LA"[..],
            "value",
            "avro",
            json!({"address":{"city":"LA"}}),
        ),
        (
            &b"\0\0\0\0\x02\x02\x02\x0a\x02OK"[..],
            "key",
            "protobuf",
            json!({"second":"OK"}),
        ),
        (
            &b"\0\0\0\0\x03{\"a\":1}"[..],
            "value",
            "json",
            json!({"a":1}),
        ),
    ] {
        for _ in 0..2 {
            let msg = registry.message("events", Some(bytes), kind).await;
            assert_eq!(msg["format"], format, "{msg}");
            assert_eq!(msg["base64"], STANDARD.encode(bytes));
            assert_eq!(
                serde_json::from_str::<Value>(msg["text"].as_str().unwrap()).unwrap(),
                expected
            );
        }
    }
    let bad = b"\0\0\0\0\x03!";
    let msg = registry.message("events", Some(bad), "value").await;
    assert_eq!(msg["base64"], STANDARD.encode(bad));
    assert_eq!(msg["format"], "hex");
    assert!(msg["decodeError"].is_string());
    cfg["registryPassword"] = "invalid".into();
    let invalid = Registry::new(&cfg).unwrap();
    let bad_auth = invalid.message("events", Some(bad), "value").await;
    assert_eq!(
        bad_auth["decodeError"],
        "Schema Registry 解码失败 (HTTP 401)。"
    );
    server.await.unwrap();
    assert_eq!(
        invalid.message("events", Some(bad), "value").await,
        bad_auth
    );
}
