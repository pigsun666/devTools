use super::*;
use std::{
    io::{BufRead, BufReader},
    process::{Command, Stdio},
    time::Duration,
};
use tokio::{io::AsyncReadExt, net::TcpListener, time::timeout};

#[test]
fn raw_preview_keeps_exact_bytes_and_format() {
    assert_eq!(
        raw_value(&[0xff, 0, 7]),
        json!({"base64":"/wAH","text":"ff0007","format":"hex"})
    );
    assert_eq!(raw_value(b"nul\0")["format"], "hex");
    assert_eq!(raw_value(b" [1,2]")["format"], "json");
    assert_eq!(raw_value(b"{")["format"], "text");
    assert_eq!(raw_value(b"true")["format"], "text");
    assert_eq!(raw_value("中文".as_bytes())["text"], "中文");
}

#[test]
fn rejects_invalid_requests_and_malformed_batches() {
    assert!(messages::Start::parse(&json!({"start":"offset","offset":"1.2"})).is_err());
    assert!(messages::Start::parse(&json!({"start":"timestamp","timestamp":-1})).is_err());
    assert!(messages::partition(&json!(2147483648i64)).is_err());
    assert!(messages::partition(&json!(null)).is_err());
    assert!(records::decode(vec![0u8; 64].into(), vec![], |_| Ok(true)).is_err());
}

fn profile(port: u16) -> Value {
    json!({"tool":"kafka","host":"127.0.0.1","port":port,"kafkaTimeout":8,"tls":false,"ssh":false})
}
fn env_port(name: &str) -> u16 {
    std::env::var(name)
        .unwrap_or_else(|_| panic!("missing {name}"))
        .parse()
        .unwrap()
}

struct Topic(String);
impl Topic {
    fn helper(&self, action: &str) -> Command {
        let mut cmd = Command::new("node");
        cmd.arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../scripts/test-kafka-native.mjs"
        ))
        .arg(action)
        .arg(&self.0);
        cmd
    }
}
impl Drop for Topic {
    fn drop(&mut self) {
        if !self.helper("cleanup").status().is_ok_and(|s| s.success()) {
            eprintln!("Could not remove isolated Kafka test topic {}", self.0);
        }
    }
}

#[tokio::test]
#[ignore = "requires the loopback KAFKA_TEST_PORT fixture and Node + KafkaJS"]
async fn kafka_workspace_interop() {
    let driver = Kafka::connect(&profile(env_port("KAFKA_TEST_PORT")))
        .await
        .unwrap();
    let topic = format!("devtools-native-{}", uuid::Uuid::new_v4().simple());
    let group = format!("{topic}-business");
    for action in ["send", "createTopic", "alterTopicConfig", "resetOffsets"] {
        assert!(driver
            .run(action, &json!({}), true)
            .await
            .unwrap_err()
            .contains("只读"));
    }
    for input in [
        json!({"topic":topic,"value":[]}),
        json!({"topic":topic,"value":"ok","headers":{"x":1}}),
        json!({"topic":topic,"value":"v","partition":-1}),
    ] {
        assert!(driver.run("send", &input, false).await.is_err());
    }
    driver.run("createTopic",&json!({"topic":topic,"partitions":2,"replicationFactor":1,"configs":{"retention.ms":"3600000"}}),false).await.unwrap();
    let fixture = Topic(topic.clone());
    let info = json!({"group":group,"topic":topic});
    let topics = driver.run("topics", &json!({}), true).await.unwrap();
    let metadata = topics
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["name"] == topic)
        .unwrap();
    assert_eq!(metadata["partitions"].as_array().unwrap().len(), 2);
    for (config, expected) in [
        (Some(json!("7200000")), Some("7200000")),
        (Some(Value::Null), None),
    ] {
        let entries = driver.run("topicConfig", &info, true).await.unwrap();
        let retention = entries
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == "retention.ms")
            .unwrap();
        assert_eq!(retention["isDefault"], false);
        if let Some(value) = config {
            driver
                .run(
                    "alterTopicConfig",
                    &json!({"topic":topic,"configs":{"retention.ms":value}}),
                    false,
                )
                .await
                .unwrap();
        }
        let entries = driver.run("topicConfig", &info, true).await.unwrap();
        let retention = entries
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == "retention.ms")
            .unwrap();
        if let Some(expected) = expected {
            assert_eq!(retention["value"], expected)
        } else {
            assert_eq!(retention["isDefault"], true)
        }
    }
    for index in 0..3 {
        let ack=driver.run("send",&json!({"topic":topic,"partition":1,"key":"key","value":json!({"seq":index}).to_string(),"headers":{"trace":"yes"}}),false).await.unwrap();
        assert_eq!(ack[0]["baseOffset"], index.to_string());
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(fixture.helper("seed").status().unwrap().success());
    let lag = driver.run("lag", &info, true).await.unwrap();
    assert_eq!(
        lag[1],
        json!({"partition":1,"committed":"1","latest":"3","lag":"2"})
    );
    assert_eq!(lag[0]["committed"], Value::Null);
    let rows = driver
        .run(
            "messages",
            &json!({"topic":topic,"partition":1,"start":"offset","offset":"1","limit":10}),
            true,
        )
        .await
        .unwrap();
    assert_eq!(rows.as_array().unwrap().len(), 2);
    assert_eq!(rows[0]["value"]["format"], "json");
    assert_eq!(rows[0]["headers"]["trace"]["text"], "yes");
    let time = rows[0]["timestamp"]
        .as_str()
        .unwrap()
        .parse::<i64>()
        .unwrap();
    let one=driver.run("messages",&json!({"topic":topic,"partition":"all","start":"timestamp","timestamp":time,"toTimestamp":time}),true).await.unwrap();
    assert_eq!(one, json!([rows[0]]));
    let tail = driver
        .run(
            "messages",
            &json!({"topic":topic,"start":"latest","limit":1,"search":"TWO"}),
            true,
        )
        .await
        .unwrap();
    assert_eq!(tail[0]["key"]["text"], "ff0007");
    assert_eq!(tail[0]["headers"]["flag"][0]["text"], "one");
    assert_eq!(tail[0]["headers"]["flag"][1]["text"], "two");
    let all = driver
        .run(
            "messages",
            &json!({"topic":topic,"partition":"all","start":"earliest","limit":10}),
            true,
        )
        .await
        .unwrap();
    assert_eq!(all.as_array().unwrap().len(), 5);
    assert_eq!(all[4]["value"], Value::Null);
    assert_eq!(driver.run("lag", &info, true).await.unwrap(), lag);
    let groups = driver.run("groups", &json!({}), true).await.unwrap();
    assert!(groups.as_array().unwrap().iter().any(|g| g["id"] == group));
    let detail = driver.run("groupDetail", &info, true).await.unwrap();
    assert_eq!(detail["state"], "Empty");
    let changed = driver
        .run(
            "resetOffsets",
            &json!({"topic":topic,"group":group,"partition":"all","start":"latest"}),
            false,
        )
        .await
        .unwrap();
    assert_eq!(
        changed,
        json!([{"partition":0,"offset":"2"},{"partition":1,"offset":"3"}])
    );
    assert_eq!(driver.run("lag", &info, true).await.unwrap()[1]["lag"], "0");
    let invalid = driver
        .run(
            "resetOffsets",
            &json!({"topic":topic,"group":group,"partition":0,"start":"offset","offset":"99"}),
            false,
        )
        .await;
    assert!(invalid.is_err());
    let mut child = fixture
        .helper("active")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut ready = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut ready)
        .unwrap();
    assert_eq!(ready.trim(), "ready");
    let active = driver.run("groupDetail", &info, true).await;
    let blocked = driver
        .run(
            "resetOffsets",
            &json!({"topic":topic,"group":group,"partition":1,"start":"earliest"}),
            false,
        )
        .await;
    drop(child.stdin.take());
    assert!(child.wait().unwrap().success());
    let active = active.unwrap();
    assert_eq!(active["state"], "Stable");
    assert_eq!(active["members"][0]["assignments"][0]["topic"], topic);
    assert!(blocked.unwrap_err().contains("Empty"));
    assert_eq!(
        driver.run("lag", &info, true).await.unwrap()[1]["committed"],
        "3"
    );
}

#[tokio::test]
#[ignore = "requires KAFKA_TEST_TLS_PORT and the disposable test CA"]
async fn verified_tls_and_sasl() {
    let mut cfg = profile(env_port("KAFKA_TEST_TLS_PORT"));
    cfg["tls"] = true.into();
    cfg["servername"] = "localhost".into();
    cfg["ca"] = std::fs::read_to_string(std::env::var("KAFKA_TEST_CA").unwrap_or_else(|_| {
        concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../.cache/native-fixtures/ca.pem"
        )
        .to_owned()
    }))
    .unwrap()
    .into();
    cfg["username"] = "fixture".into();
    cfg["password"] = "native-fixture-pass".into();
    for mechanism in ["plain", "scram-sha-256", "scram-sha-512"] {
        cfg["kafkaMechanism"] = mechanism.into();
        let driver = Kafka::connect(&cfg).await.unwrap();
        assert!(driver
            .run("topics", &json!({}), true)
            .await
            .unwrap()
            .is_array());
    }
    cfg["servername"] = "wrong.example.invalid".into();
    assert!(Kafka::connect(&cfg).await.err().unwrap().contains("TLS"));
    cfg["servername"] = "localhost".into();
    cfg["password"] = "wrong-credential".into();
    let failure = Kafka::connect(&cfg).await.err().unwrap();
    assert!(!failure.contains("wrong-credential"));
}

#[tokio::test]
#[ignore = "requires loopback sockets"]
async fn cancelled_handshake_closes_connection() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cfg = profile(listener.local_addr().unwrap().port());
    let pending = tokio::spawn(async move { Kafka::connect(&cfg).await });
    let (mut stream, _) = listener.accept().await.unwrap();
    let length = stream.read_i32().await.unwrap();
    let mut frame = vec![0; length as usize];
    stream.read_exact(&mut frame).await.unwrap();
    pending.abort();
    let mut byte = [0];
    assert_eq!(
        timeout(Duration::from_secs(2), stream.read(&mut byte))
            .await
            .unwrap()
            .unwrap(),
        0
    );
}
