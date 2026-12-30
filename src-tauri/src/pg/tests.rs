use super::*;

fn fixture(port: u16) -> Value {
    json!({"tool":"postgres", "host":"127.0.0.1", "port":port, "database":"workbench_bench",
           "username":"workbench", "password":"", "tls":false, "ssh":false})
}

#[test]
fn only_local_direct_connections_are_accepted() {
    let config = fixture(56413);
    assert!(validate_profile(&config).is_ok());
    for (field, value) in [
        ("port", json!(0)),
        ("port", json!(65536)),
        ("host", json!("192.0.2.1")),
        ("host", json!("remote.example")),
        ("host", json!("/tmp")),
        ("username", json!("")),
        ("database", json!("a".repeat(64))),
        ("tls", json!(true)),
        ("ssh", json!(true)),
        ("tool", json!("redis")),
    ] {
        let mut invalid = config.clone();
        invalid[field] = value;
        assert!(validate_profile(&invalid).is_err());
    }
    assert_eq!(quote("a\"b"), "\"a\"\"b\"");
}

async fn local_database() -> Client {
    let port = std::env::var("PG_TEST_PORT")
        .expect("Start scripts/pg-fixture.sh and set PG_TEST_PORT")
        .parse()
        .unwrap();
    connect(&fixture(port), None).await.unwrap()
}

#[tokio::test]
#[ignore = "requires scripts/pg-fixture.sh and PG_TEST_PORT"]
async fn pg_catalog_and_table_grid() -> Result<()> {
    let c = local_database().await;
    assert!(databases(&c)
        .await?
        .as_array()
        .unwrap()
        .contains(&json!("workbench_bench")));
    set_schema(&c, "public").await?;
    assert!(set_schema(&c, "missing_schema").await.is_err());
    let schemas = run(&c, "schemas", &json!({})).await?;
    assert_eq!(schemas["database"], "workbench_bench");
    assert!(schemas["schemas"]
        .as_array()
        .unwrap()
        .iter()
        .any(|s| s["name"] == "public"));
    let items = run(
        &c,
        "objects",
        &json!({"schema":"public", "kind":"table", "search":"orders"}),
    )
    .await?;
    assert_eq!(items["objects"][0]["name"], "bench_orders");
    let completion = run(&c, "completion", &json!({})).await?;
    assert!(completion["objects"]
        .as_array()
        .unwrap()
        .iter()
        .any(|o| o["name"] == "bench_recent"));
    let columns = run(
        &c,
        "completionColumns",
        &json!({"relations":[{"name":"bench_orders","schema":"public"}]}),
    )
    .await?;
    assert_eq!(columns["columns"][0]["name"], "id");
    let details = run(
        &c,
        "details",
        &json!({"kind":"table","schema":"public","name":"bench_orders"}),
    )
    .await?;
    assert!(details["sql"].as_str().unwrap().contains("PRIMARY KEY"));
    assert_eq!(details["columns"][0]["primaryKey"], true);
    assert!(details["dependencies"]
        .as_array()
        .unwrap()
        .iter()
        .any(|d| d["name"] == "bench_recent"));
    let view = run(
        &c,
        "ddl",
        &json!({"kind":"view","schema":"public","name":"bench_recent"}),
    )
    .await?;
    assert!(view["sql"].as_str().unwrap().contains("CREATE VIEW"));
    let grid = run(&c, "rows", &json!({"schema":"public", "table":"bench_orders", "limit":2,"offset":1,
        "filters":[{"column":"id","op":"lt","value":"5"},{"column":"label","op":"contains","value":"订单"}],
        "sort":[{"column":"id","direction":"desc"}]})).await?;
    assert_eq!(grid["primaryKey"], json!(["id"]));
    assert_eq!(grid["hasMore"], true);
    assert_eq!(
        grid["rows"][0],
        json!(["3", "订单 3", "3.75", "2026-01-04", null])
    );
    assert_eq!(grid["rowCount"], 2);
    let empty = run(
        &c,
        "rows",
        &json!({"schema":"public","table":"bench_recent","offset":10}),
    )
    .await?;
    assert_eq!(empty["headers"][0], "id");
    assert_eq!(empty["rows"], json!([]));
    Ok(())
}

#[tokio::test]
#[ignore = "requires scripts/pg-fixture.sh and PG_TEST_PORT"]
async fn pg_query_results_and_read_only_recovery() -> Result<()> {
    let c = local_database().await;
    let result = run(&c,"query",&json!({"sql":"/* 一 /* 二 */ */ SELECT 1 AS x, NULL AS x, true, 9007199254740993::bigint, 2.30::numeric;"})).await?;
    assert_eq!(result["headers"][1], "x");
    assert_eq!(
        result["rows"][0],
        json!([1, null, true, "9007199254740993", "2.30"])
    );
    let plan = run(&c, "explain", &json!({"sql":"SELECT * FROM bench_orders"})).await?;
    assert_eq!(plan["headers"][0], "QUERY PLAN");
    let status = run(&c, "query", &json!({"sql":"SHOW transaction_read_only"})).await?;
    assert_eq!(status["rows"][0][0], "on");
    for sql in [
        "-- comment\rCOMMIT",
        "BEGIN READ WRITE",
        "SELECT 1; SELECT 2",
        "DELETE FROM bench_orders WHERE false",
        "WITH q AS (SELECT 1) DELETE FROM bench_orders WHERE false",
        "SELECT 1 / 0",
    ] {
        assert!(
            run(&c, "query", &json!({"sql":sql})).await.is_err(),
            "{sql}"
        );
    }
    let script = run(&c,"script",&json!({"sql":"SELECT ';'; SELECT generate_series(1,10003);",
        "statements":[{"text":"SELECT ';'","line":1},{"text":"SELECT generate_series(1,10003)","line":1}]})).await?;
    assert_eq!(script["results"][0]["rows"][0][0], ";");
    assert_eq!(script["results"][1]["rowCount"], 10003);
    assert_eq!(script["results"][1]["truncated"], true);
    assert_eq!(script["results"][1]["rows"].as_array().unwrap().len(), 9999);
    Ok(())
}
