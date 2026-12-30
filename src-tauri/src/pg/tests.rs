use super::*;

fn fixture(port: u16) -> Value {
    json!({"tool":"postgres", "host":"127.0.0.1", "port":port, "database":"workbench_bench",
           "username":"workbench", "password":"", "tls":false, "ssh":false})
}

#[test]
fn invalid_profiles_are_rejected() {
    let config = fixture(56413);
    assert!(validate_profile(&config).is_ok());
    for (field, value) in [
        ("port", json!(0)),
        ("port", json!(65536)),
        ("host", json!("/tmp")),
        ("username", json!("")),
        ("database", json!("a".repeat(64))),
        ("tls", json!("true")),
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

async fn call(scope: &mut Scope, c: &Client, action: &str, args: Value) -> Result<Value> {
    scope.run(c, action, &args, &Control::default(), None).await
}

fn batch(commands: &[&str]) -> Value {
    let statements: Vec<_> = commands
        .iter()
        .enumerate()
        .map(|(i, s)| json!({"text":s,"line":i+1}))
        .collect();
    json!({"sql":commands.join(";\n"),"statements":statements,"lineOffset":4})
}

#[tokio::test]
#[ignore = "requires PG_TEST_PORT"]
async fn manual_transaction_commit_rollback_and_recovery() -> Result<()> {
    let c = local_database().await;
    let s = &mut Scope::new(false, None);
    let q = |sql: &str| json!({"sql":sql});
    let op = |operation: &str| json!({"operation":operation});
    assert_eq!(
        call(s, &c, "query", q("SHOW statement_timeout")).await?["rows"],
        json!([["30s"]])
    );
    call(
        s,
        &c,
        "query",
        q("CREATE TEMP TABLE tasks(id int PRIMARY KEY, label text)"),
    )
    .await?;
    assert_eq!(
        call(s, &c, "transaction", op("begin")).await?["transaction"],
        true
    );
    let inserted = call(
        s,
        &c,
        "query",
        q("INSERT INTO tasks VALUES (1,'测试') RETURNING id,label"),
    )
    .await?;
    assert_eq!(inserted["rows"], json!([[1, "测试"]]));
    assert_eq!(inserted["transaction"], true);
    let edited = call(s, &c, "query", q("UPDATE tasks SET label='done'")).await?;
    assert_eq!(edited["rowCount"], 1);
    assert_eq!(edited["truncated"], false);
    s.read_only = true;
    assert!(call(s, &c, "transaction", op("commit")).await.is_err());
    call(s, &c, "transaction", op("rollback")).await?;
    s.read_only = false;
    assert_eq!(
        call(s, &c, "query", q("SELECT * FROM tasks")).await?["rows"],
        json!([])
    );
    call(s, &c, "transaction", op("begin")).await?;
    let response = call(
        s,
        &c,
        "script",
        batch(&["INSERT INTO tasks VALUES(2,'x')", "SELECT id FROM tasks"]),
    )
    .await?;
    assert_eq!(response["outcome"], "pending");
    assert_eq!(response["results"][0]["transaction"], true);
    call(s, &c, "transaction", op("commit")).await?;
    call(s, &c, "transaction", op("begin")).await?;
    assert!(
        call(s, &c, "query", q("INSERT INTO tasks VALUES(2,'duplicate')"))
            .await
            .is_err()
    );
    assert_eq!(
        call(s, &c, "transaction", op("commit")).await?["outcome"],
        "rolledBack"
    );
    assert_eq!(
        call(s, &c, "query", q("SELECT * FROM tasks")).await?["rows"],
        json!([[2, "x"]])
    );
    assert_eq!(
        call(
            s,
            &c,
            "explain",
            json!({"sql":"SELECT * FROM tasks","analyze":true})
        )
        .await?["command"],
        "EXPLAIN"
    );
    assert!(call(s, &c, "query", q("SELECT bad_column FROM tasks"))
        .await
        .unwrap_err()
        .contains("位置 8"));
    Ok(())
}

#[tokio::test]
#[ignore = "requires PG_TEST_PORT"]
async fn scripts_validate_before_begin_and_publish_only_on_commit() -> Result<()> {
    let c = local_database().await;
    let s = &mut Scope::new(false, None);
    let table = "CREATE TEMP TABLE log_entries(n int PRIMARY KEY)";
    let write = "INSERT INTO log_entries VALUES (1)";
    let read = "SELECT n FROM log_entries";
    let script = batch(&[
        "BEGIN",
        table,
        write,
        read,
        "UPDATE log_entries SET n=2",
        "COMMIT",
    ]);
    let result = call(s, &c, "script", script).await?;
    assert_eq!(result["statementCount"], 6);
    assert_eq!(result["outcome"], "committed");
    assert_eq!(result["catalogChanged"], true);
    assert_eq!(result["results"][0]["rows"], json!([[1]]));
    let failed = call(s, &c, "script", batch(&[write, write]))
        .await
        .unwrap_err();
    assert!(
        failed.contains("第 2 条（第 6 行）") && failed.contains("已回滚"),
        "{failed}"
    );
    let rollback = call(
        s,
        &c,
        "script",
        batch(&["START TRANSACTION", write, "ROLLBACK WORK"]),
    )
    .await?;
    assert_eq!(rollback["outcome"], "rolledBack");
    for commands in [
        vec![write, "COMMIT"],
        vec!["BEGIN", write, "COMMIT AND CHAIN"],
        vec!["BEGIN; COMMIT", write, "END"],
        vec!["SELECT 1; COMMIT", write],
    ] {
        assert!(call(s, &c, "script", batch(&commands)).await.is_err())
    }
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("result.csv");
    std::fs::write(&path, "old").unwrap();
    let files = crate::files::Files::default();
    let file = || {
        let ticket = files.register("session", path.clone());
        files
            .take("session", ticket["id"].as_str().unwrap())
            .unwrap()
    };
    let bad = batch(&[
        "CREATE TEMP TABLE deferred_keys(n int UNIQUE DEFERRABLE INITIALLY DEFERRED)",
        "INSERT INTO deferred_keys VALUES (1),(1)",
        read,
    ]);
    let error = s
        .run(&c, "script", &bad, &Control::default(), Some(file()))
        .await
        .unwrap_err();
    assert!(error.contains("提交事务失败"), "{error}");
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "old");
    let result = s
        .run(
            &c,
            "script",
            &batch(&[read]),
            &Control::default(),
            Some(file()),
        )
        .await?;
    assert_eq!(result["results"][0]["rowCount"], 1);
    assert!(std::fs::read_to_string(&path).unwrap().contains('2'));
    Ok(())
}

#[tokio::test]
#[ignore = "requires scripts/pg-fixture.sh and PG_TEST_PORT"]
async fn schema_scope_resolution_and_read_only_scripts() -> Result<()> {
    let c = local_database().await;
    let s = &mut Scope::new(false, None);
    let resolved = call(
        s,
        &c,
        "query",
        json!({"sql":"SELECT * FROM scoped_items","autoSchema":true}),
    )
    .await?;
    assert_eq!(
        resolved["resolvedRelation"],
        "\"bench_scope\".\"scoped_items\""
    );
    assert_eq!(resolved["rows"], json!([[42]]));
    assert!(call(
        s,
        &c,
        "query",
        json!({"sql":"SELECT * FROM ambiguous_items","autoSchema":true})
    )
    .await
    .unwrap_err()
    .contains("同名表"));
    let s = &mut Scope::new(true, Some("bench_scope"));
    for _ in 0..2 {
        let result = call(
            s,
            &c,
            "query",
            json!({"sql":"SELECT current_schema(),id FROM scoped_items"}),
        )
        .await?;
        assert_eq!(result["rows"], json!([["bench_scope", 42]]));
    }
    let result = call(
        s,
        &c,
        "script",
        batch(&["BEGIN READ WRITE", "SHOW transaction_read_only", "END"]),
    )
    .await?;
    assert_eq!(result["results"][0]["rows"], json!([["on"]]));
    assert!(call(
        s,
        &c,
        "script",
        batch(&["SELECT 1", "DELETE FROM bench_orders"])
    )
    .await
    .is_err());
    assert!(
        call(s, &c, "explain", json!({"sql":"SELECT 1","analyze":true}))
            .await
            .is_err()
    );
    Ok(())
}

#[test]
fn commit_and_cancel_are_mutually_exclusive() {
    let control = Control::default();
    control.finishing().unwrap();
    assert!(!control.cancel());
    let control = Control::default();
    assert!(control.cancel());
    assert!(control.finishing().is_err());
}
