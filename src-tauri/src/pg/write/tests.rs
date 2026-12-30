use super::*;
use tokio_postgres::{Config, NoTls};

struct Fixture {
    client: Client,
    schema: String,
}

impl Fixture {
    // Every test is confined to its own session's temporary schema, including DDL.
    async fn new() -> Self {
        let port = std::env::var("PG_TEST_PORT")
            .expect("set PG_TEST_PORT")
            .parse()
            .unwrap();
        let (client, connection) = Config::new()
            .host("127.0.0.1")
            .port(port)
            .user("workbench")
            .dbname("workbench_bench")
            .connect(NoTls)
            .await
            .unwrap();
        tokio::spawn(async move { connection.await.unwrap() });
        client
            .batch_execute("CREATE TEMP TABLE init_test_schema (id integer)")
            .await
            .unwrap();
        let schema: String = client
            .query_one(
                "SELECT nspname FROM pg_catalog.pg_namespace WHERE oid = pg_my_temp_schema()",
                &[],
            )
            .await
            .unwrap()
            .get(0);
        assert!(schema.starts_with("pg_temp_"));
        Self { client, schema }
    }

    async fn call(
        &self,
        action: &str,
        table: &str,
        mut input: Value,
        transaction: bool,
    ) -> Result<Value> {
        input["schema"] = json!(self.schema);
        input["table"] = json!(table);
        run(
            &self.client,
            action,
            &input,
            transaction,
            &Control::default(),
        )
        .await
    }

    async fn count(&self, table: &str) -> i64 {
        let sql = format!("SELECT count(*) FROM pg_temp.{}", quote(table));
        self.client
            .query_one(sql.as_str(), &[])
            .await
            .unwrap()
            .get(0)
    }
}

#[tokio::test]
#[ignore = "requires scripts/pg-fixture.sh and PG_TEST_PORT"]
async fn mutations_use_text_parameters_snapshots_and_savepoints() -> Result<()> {
    let db = Fixture::new().await;
    db.client
        .batch_execute(
            "CREATE TEMP TABLE edits (k int, id bigint, price numeric, doc json, flags boolean[],
          note text, total numeric GENERATED ALWAYS AS (price * 2) STORED, PRIMARY KEY (id,k))",
        )
        .await
        .unwrap();
    let record = json!({"kind":"insert", "values":{"k":1, "id":"9007199254740993",
        "price":"12345678901234567890.012300", "doc":"{\"key\": 5}", "flags":"{t,f}", "note":null}});
    let result = db
        .call("mutate", "edits", json!({"operations":[record]}), false)
        .await?;
    assert_eq!(result, json!({"rowCount":1}));
    let keys = json!({"k":1, "id":"9007199254740993"});
    let original = json!({"doc":"{\"key\": 5}", "note":null, "price":"12345678901234567890.012300", "flags":"{t,f}"});
    let change =
        json!({"kind":"update","keys":keys,"original":original,"changes":{"note":"x'; -- 🦀"}});
    db.call("mutate", "edits", json!({"operations":[change]}), false)
        .await?;
    let note: String = db
        .client
        .query_one("SELECT note FROM pg_temp.edits", &[])
        .await
        .unwrap()
        .get(0);
    assert_eq!(note, "x'; -- 🦀");
    let second = json!({"kind":"insert", "values":{"k":2,"id":3}});
    let stale = db
        .call(
            "mutate",
            "edits",
            json!({"operations":[second,change]}),
            false,
        )
        .await
        .unwrap_err();
    assert!(stale.contains("第 2 项改动失败"));
    assert_eq!(db.count("edits").await, 1);
    for invalid in [
        json!({"keys":{"k":1},"changes":{"note":"bad"}}),
        json!({"keys":keys,"changes":{"total":55}}),
        json!({"keys":keys,"changes":{}}),
    ] {
        assert!(db.call("update", "edits", invalid, false).await.is_err());
    }
    db.client.batch_execute("BEGIN").await.unwrap();
    db.call(
        "update",
        "edits",
        json!({"keys":keys,"changes":{"note":"kept"}}),
        true,
    )
    .await?;
    let duplicate = db
        .call(
            "mutate",
            "edits",
            json!({"operations":[second,record]}),
            true,
        )
        .await
        .unwrap_err();
    assert!(duplicate.contains("23505"));
    assert_eq!(db.count("edits").await, 1);
    let note: String = db
        .client
        .query_one("SELECT note FROM pg_temp.edits", &[])
        .await
        .unwrap()
        .get(0);
    assert_eq!(note, "kept");
    db.client.batch_execute("ROLLBACK").await.unwrap();
    let delete = json!({"kind":"delete","keys":keys,"original":{"note":"x'; -- 🦀"}});
    db.call("mutate", "edits", json!({"operations":[delete]}), false)
        .await?;
    assert_eq!(db.count("edits").await, 0);
    Ok(())
}

#[tokio::test]
#[ignore = "requires scripts/pg-fixture.sh and PG_TEST_PORT"]
async fn csv_and_grid_import_are_atomic_without_a_primary_key() -> Result<()> {
    let db = Fixture::new().await;
    db.client
        .batch_execute(
            "CREATE TEMP TABLE loads (id int UNIQUE DEFERRABLE INITIALLY DEFERRED,
            note text, auto_id bigint GENERATED ALWAYS AS IDENTITY)",
        )
        .await
        .unwrap();
    let batch = json!({"operations":[{"kind":"insert","values":{"id":1}}]});
    assert!(db
        .call("mutate", "loads", batch.clone(), false)
        .await
        .is_err());
    db.call("importRows", "loads", batch, false).await?;
    let invalid = json!({"operations":[{"kind":"delete","keys":{}}]});
    assert!(db
        .call("importRows", "loads", invalid, false)
        .await
        .is_err());
    let mut csv = json!({
        "mapping":[{"column":"id","source":1},{"column":"note","source":0}],
        "rows":[{"line":4,"values":[null,"2"]},{"line":8,"values":["abc","1"]}]
    });
    let failure = db.call("importCsv", "loads", csv.clone(), false).await?;
    assert_eq!(failure["failed"]["line"], 8);
    assert_eq!(failure["inserted"], 0);
    assert_eq!(db.count("loads").await, 1);
    csv["rows"][1]["values"] = json!(["missing"]);
    let failure = db.call("importCsv", "loads", csv.clone(), false).await?;
    assert_eq!(failure["failed"]["message"], "源记录缺少映射列。");
    assert_eq!(db.count("loads").await, 1);
    csv["rows"][1]["values"] = json!(["line\n2", "3"]);
    assert!(db
        .call("importCsv", "loads", csv.clone(), true)
        .await
        .is_err());
    assert_eq!(
        db.call("importCsv", "loads", csv.clone(), false).await?["inserted"],
        2
    );
    assert_eq!(db.count("loads").await, 3);
    for invalid in ["id", "auto_id", "missing"] {
        csv["mapping"][1]["column"] = json!(invalid);
        assert!(db
            .call("importCsv", "loads", csv.clone(), false)
            .await
            .is_err());
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires scripts/pg-fixture.sh and PG_TEST_PORT"]
async fn design_preview_apply_rollback_and_table_menu() -> Result<()> {
    let db = Fixture::new().await;
    let table = "with\"quotes";
    let mut design = json!({"mode":"create","operations":[
        {"kind":"column","name":"id","type":"integer","identity":"by_default"},
        {"kind":"column","name":"text","type":"varchar(40)","defaultValue":"O'Brien\\ok","notNull":true},
        {"kind":"column","name":"code","type":"integer","defaultExpression":"1 + 2"},
        {"kind":"primary","name":"pk","columns":["id"]},
        {"kind":"unique","name":"uq","columns":["text"],"comment":"unique"},
        {"kind":"check","name":"ck","expression":"code >= 0 AND text <> 'a;b'"},
        {"kind":"index","name":"ix","columns":["code"],"method":"hash","comment":"index"},
        {"kind":"tableComment","comment":"hello"}
    ]});
    let preview = db.call("design", table, design.clone(), true).await?;
    assert!(preview["sql"]
        .as_str()
        .unwrap()
        .contains("\"with\"\"quotes\""));
    design["apply"] = json!(true);
    assert!(db
        .call("design", table, design.clone(), true)
        .await
        .is_err());
    assert_eq!(db.call("design", table, design, false).await?, preview);
    db.call(
        "mutate",
        table,
        json!({"operations":[{"kind":"insert","values":{}}]}),
        false,
    )
    .await?;
    let row = db
        .client
        .query_one("SELECT text, code FROM pg_temp.\"with\"\"quotes\"", &[])
        .await
        .unwrap();
    assert_eq!(row.get::<_, String>(0), "O'Brien\\ok");
    assert_eq!(row.get::<_, i32>(1), 3);
    let bad = json!({"mode":"alter","apply":true,"operations":[
        {"kind":"renameColumn","name":"code","to":"score"},
        {"kind":"dropColumn","name":"missing"}]});
    assert!(db.call("design", table, bad, false).await.is_err());
    let changes = json!({"mode":"alter","apply":true,"operations":[
        {"kind":"renameColumn","name":"code","to":"score"},
        {"kind":"alterColumn","name":"score","type":"bigint","notNull":true,
            "defaultExpression":null,"defaultValue":"7","comment":"updated"},
        {"kind":"dropIndex","name":"ix"},
        {"kind":"dropConstraint","name":"ck"},
        {"kind":"column","name":"extra","type":"jsonb","defaultExpression":"'{}'::jsonb"},
        {"kind":"dropColumn","name":"extra"}]});
    db.call("design", table, changes, false).await?;
    let duplicate = json!({"operation":"duplicate","name":"copy"});
    assert!(db
        .call("tableCommand", table, duplicate.clone(), true)
        .await
        .is_err());
    db.call("tableCommand", table, duplicate, false).await?;
    assert_eq!(db.count("copy").await, 0);
    let unrelated =
        json!({"mode":"alter","apply":true,"operations":[{"kind":"dropIndex","name":"uq"}]});
    assert!(db.call("design", "copy", unrelated, false).await.is_err());
    db.call(
        "tableCommand",
        "copy",
        json!({"operation":"rename","name":"renamed"}),
        false,
    )
    .await?;
    db.call(
        "tableCommand",
        "renamed",
        json!({"operation":"drop"}),
        false,
    )
    .await?;
    let deleted = db
        .call("tableCommand", table, json!({"operation":"delete"}), false)
        .await?;
    assert_eq!(deleted["rowCount"], 1);
    db.call(
        "tableCommand",
        table,
        json!({"operation":"truncate"}),
        false,
    )
    .await?;
    db.call("tableCommand", table, json!({"operation":"drop"}), false)
        .await?;
    db.client
        .batch_execute("CREATE TEMP TABLE parent (id int) PARTITION BY RANGE (id)")
        .await
        .unwrap();
    for operation in ["delete", "truncate", "drop"] {
        let error = db
            .call(
                "tableCommand",
                "parent",
                json!({"operation":operation}),
                false,
            )
            .await
            .unwrap_err();
        assert!(error.contains("分区"));
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires scripts/pg-fixture.sh and PG_TEST_PORT"]
async fn cancellation_before_commit_rolls_back_the_whole_batch() -> Result<()> {
    let db = Fixture::new().await;
    db.client.batch_execute(
        "CREATE TEMP TABLE delayed (id integer PRIMARY KEY, value text DEFAULT pg_sleep(0.25)::text)"
    ).await.unwrap();
    let input = json!({"schema":db.schema,"table":"delayed","operations":[
        {"kind":"insert","values":{"id":1,"value":"first"}},
        {"kind":"insert","values":{"id":2}}]});
    for manual in [false, true] {
        if manual {
            db.client.batch_execute("BEGIN").await.unwrap();
        }
        let control = Control::default();
        let (result, cancelled) =
            tokio::join!(run(&db.client, "mutate", &input, manual, &control), async {
                tokio::time::sleep(std::time::Duration::from_millis(40)).await;
                control.cancel()
            });
        assert!(cancelled);
        assert!(result.unwrap_err().contains("取消"));
        assert_eq!(db.count("delayed").await, 0);
        if manual {
            db.client.batch_execute("ROLLBACK").await.unwrap();
        }
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires scripts/pg-fixture.sh and PG_TEST_PORT"]
async fn read_only_scope_permits_preview_but_never_applies_writes() -> Result<()> {
    let db = Fixture::new().await;
    let mut scope = super::super::Scope::new(true, None);
    let mut design = json!({"schema":db.schema, "table":"protected", "mode":"create",
        "operations":[{"kind":"column","name":"id","type":"integer"}]});
    for manual in [false, true] {
        if manual {
            scope
                .run(
                    &db.client,
                    "transaction",
                    &json!({"operation":"begin"}),
                    &Control::default(),
                    None,
                )
                .await?;
            // Turning off the UI read-only switch must not elevate an existing read-only transaction.
            scope.read_only = false;
        }
        design["apply"] = json!(false);
        let preview = scope
            .run(&db.client, "design", &design, &Control::default(), None)
            .await?;
        assert!(preview["sql"].as_str().unwrap().starts_with("CREATE TABLE"));
        design["apply"] = json!(true);
        for action in [
            "design",
            "update",
            "mutate",
            "importCsv",
            "importRows",
            "tableCommand",
        ] {
            let error = scope
                .run(&db.client, action, &design, &Control::default(), None)
                .await
                .unwrap_err();
            assert!(error.contains("只读"), "{action}: {error}");
        }
        if manual {
            scope
                .run(
                    &db.client,
                    "transaction",
                    &json!({"operation":"rollback"}),
                    &Control::default(),
                    None,
                )
                .await?;
        }
    }
    Ok(())
}
