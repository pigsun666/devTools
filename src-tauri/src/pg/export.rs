//! A table gets a separate read-only snapshot. Script output must run on the
//! editor's transaction so it can see uncommitted changes and temporary tables.
use super::{
    connect, db_error,
    query::{result, Budget},
    rows, transport, Client, Control, Result, ToSql, Value,
};
use crate::files::Csv;
use futures_util::TryStreamExt;
use std::{
    collections::HashSet,
    pin::pin,
    time::{Duration, Instant},
};
use tokio_postgres::{CancelToken, SimpleQueryMessage};

fn projection(input: &Value) -> Result<Vec<&str>> {
    let names = input["columns"]
        .as_array()
        .filter(|a| (1..=1600).contains(&a.len()))
        .ok_or("请选择要导出的列。")?;
    let mut seen = HashSet::new();
    names
        .iter()
        .map(|v| {
            v.as_str()
                .filter(|s| !s.is_empty() && s.len() <= 63 && !s.contains('\0') && seen.insert(*s))
                .ok_or_else(|| "导出列名无效或重复。".into())
        })
        .collect()
}

// Dropping a tokio-postgres request alone lets the background connection
// continue draining it. Cancel a pending FETCH through the same SSH/TLS route.
struct PendingRead<'a> {
    cfg: &'a Value,
    token: Option<CancelToken>,
}

impl Drop for PendingRead<'_> {
    fn drop(&mut self) {
        if let Some(token) = self.token.take() {
            let cfg = self.cfg.clone();
            tokio::spawn(async move {
                let _ = transport::cancel(&cfg, token).await;
            });
        }
    }
}

pub async fn table(
    cfg: &Value,
    database: &str,
    input: &Value,
    options: &Value,
    mut output: Csv,
    progress: impl Fn(u64),
) -> Result<Value> {
    let columns = projection(input)?;
    output.format(options)?;
    let client = connect(cfg, Some(database)).await?;
    let mut pending = PendingRead {
        cfg,
        token: Some(client.cancel_token()),
    };
    let read = async {
        client.batch_execute("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout = 120000")
            .await.map_err(db_error)?;
        let query = rows::select(&client, input, Some(&columns)).await?;
        stream(&client, &query.sql, &query.args(), &mut output, &progress, None).await?;
        client.batch_execute("ROLLBACK").await.map_err(db_error)
    }.await;
    pending.token = None;
    read?;
    drop(client);
    // An interrupted sync may finish in the blocking pool, but only this
    // awaiting task can rename the file. Cancellation never replaces a target.
    let mut output = tokio::task::spawn_blocking(move || {
        output.seal()?;
        Ok::<_, String>(output)
    })
    .await
    .map_err(|e| e.to_string())??;
    output.publish_table()?;
    progress(output.count());
    Ok(output.count().into())
}

pub(super) async fn script(
    client: &Client,
    sql: &str,
    output: &mut Csv,
    control: &Control,
    budget: &mut Budget,
) -> Result<Value> {
    stream(client, sql, &[], output, |_| {}, Some((control, budget))).await
}

async fn stream(
    client: &Client,
    sql: &str,
    args: &[&(dyn ToSql + Sync)],
    output: &mut Csv,
    progress: impl Fn(u64),
    mut preview: Option<(&Control, &mut Budget)>,
) -> Result<Value> {
    if let Some((control, _)) = &preview {
        control.check()?;
    }
    // Describe without execution to distinguish numeric columns from text.
    // FETCH in text format keeps arbitrary PostgreSQL types and exact decimals.
    let statement = client.prepare(sql).await.map_err(db_error)?;
    let headers: Vec<_> = statement
        .columns()
        .iter()
        .map(|col| col.name().to_owned())
        .collect();
    let types: Vec<_> = statement
        .columns()
        .iter()
        .map(|col| col.type_().oid())
        .collect();
    output.begin(&headers, &types)?;
    client
        .execute(
            &format!("DECLARE devtools_export NO SCROLL CURSOR FOR {sql}"),
            args,
        )
        .await
        .map_err(db_error)?;
    let mut rows = Vec::new();
    let mut last_report: Option<Instant> = None;
    let mut keep_preview = preview.is_some();
    loop {
        if let Some((control, _)) = &preview {
            control.check()?;
        }
        let start = output.count();
        let mut batch = pin!(client
            .simple_query_raw("FETCH FORWARD 64 FROM devtools_export")
            .await
            .map_err(db_error)?);
        while let Some(message) = batch.try_next().await.map_err(db_error)? {
            if let SimpleQueryMessage::Row(row) = message {
                let fields = (0..row.len())
                    .map(|i| row.try_get(i).map_err(db_error))
                    .collect::<Result<Vec<_>>>()?;
                output.row(&fields)?;
                if keep_preview {
                    if let Some((_, budget)) = &mut preview {
                        let value = Value::Array(fields.into_iter().map(Value::from).collect());
                        keep_preview = budget.keep(&value);
                        if keep_preview {
                            rows.push(value);
                        }
                    }
                }
            }
        }
        if output.count() > start
            && last_report.is_none_or(|t| t.elapsed() >= Duration::from_millis(150))
        {
            progress(output.count());
            last_report = Some(Instant::now());
        }
        if output.count() - start < 64 {
            break;
        }
    }
    client
        .batch_execute("CLOSE devtools_export")
        .await
        .map_err(db_error)?;
    Ok(result(headers, rows, output.count(), "SELECT"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::Files;
    use serde_json::json;
    use std::{
        fs,
        sync::atomic::{AtomicU64, Ordering},
    };

    #[test]
    fn rejects_empty_or_duplicate_columns() {
        assert!(projection(&json!({"columns":[]})).is_err());
        assert!(projection(&json!({"columns":["x","x"]})).is_err());
        assert!(projection(&json!({"columns":["x",true]})).is_err());
        assert_eq!(
            projection(&json!({"columns":["b","a"]})).unwrap(),
            vec!["b", "a"]
        );
    }

    fn fixture() -> Value {
        let port: u16 = std::env::var("PG_TEST_PORT").unwrap().parse().unwrap();
        json!({"tool":"postgres","host":"127.0.0.1","port":port,"database":"workbench_bench",
            "username":"workbench","password":"","tls":false,"ssh":false})
    }

    #[tokio::test]
    #[ignore = "requires scripts/pg-fixture.sh and PG_TEST_PORT"]
    async fn filtered_table_and_complete_export_ignore_grid_page_limits() -> Result<()> {
        let cfg = fixture();
        let dir = tempfile::tempdir().unwrap();
        let files = Files::default();
        let target = dir.path().join("orders.csv");
        let options = json!({"header":false,"bom":false,"lineEnding":"lf"});
        let progress = AtomicU64::new(0);
        let report = |count| progress.store(count, Ordering::Relaxed);
        let ticket = files.register("tab", target.clone());
        let output = files.take("tab", ticket["id"].as_str().unwrap())?;
        let mut criteria = json!({"schema":"public","table":"bench_orders","columns":["label","id"],
            "limit":1,"offset":100,"sort":[{"column":"id","direction":"desc"}],
            "filters":[{"column":"id","op":"lte","value":"130"},{"column":"label","op":"contains","value":"订单"}]});
        assert_eq!(
            table(&cfg, "workbench_bench", &criteria, &options, output, report).await?,
            130
        );
        assert_eq!(progress.load(Ordering::Relaxed), 130);
        let text = fs::read_to_string(&target).unwrap();
        assert!(text.starts_with("\"订单 130\",\"130\"\n"));
        assert!(text.ends_with("\"订单 1\",\"1\"\n"));
        assert_eq!(text.lines().count(), 130);
        let ticket = files.register("tab", target.clone());
        let output = files.take("tab", ticket["id"].as_str().unwrap())?;
        criteria["filters"] = json!([]);
        assert_eq!(
            table(&cfg, "workbench_bench", &criteria, &options, output, report).await?,
            10_000
        );
        assert_eq!(fs::read_to_string(&target).unwrap().lines().count(), 10_000);
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires scripts/pg-fixture.sh and PG_TEST_PORT"]
    async fn cancelling_after_first_batch_preserves_target_and_allows_retry() -> Result<()> {
        let cfg = fixture();
        let dir = tempfile::tempdir().unwrap();
        let files = Files::default();
        let target = dir.path().join("orders.csv");
        fs::write(&target, "old").unwrap();
        let ticket = files.register("tab", target.clone());
        let open = || files.take("tab", ticket["id"].as_str().unwrap());
        let input = json!({"schema":"public","table":"bench_orders","columns":["id"]});
        let options = json!({"header":true,"bom":true,"lineEnding":"crlf"});
        let first_batch = tokio::sync::Notify::new();
        tokio::select! {
            biased;
            _ = first_batch.notified() => {},
            result = table(&cfg, "workbench_bench", &input, &options, open()?, |_| first_batch.notify_one()) => {
                panic!("Expected to cancel a running export: {result:?}");
            }
        }
        assert_eq!(fs::read_to_string(&target).unwrap(), "old");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        drop(open()?);
        Ok(())
    }

    #[tokio::test]
    #[ignore = "requires scripts/pg-fixture.sh and PG_TEST_PORT"]
    async fn script_exports_transaction_local_rows_beyond_preview_budget() -> Result<()> {
        let client = connect(&fixture(), None).await?;
        client.batch_execute("BEGIN; CREATE TEMP TABLE temp_export ON COMMIT DROP AS
                SELECT (-i * 1.2500)::numeric AS n, '=x'::text AS label FROM generate_series(1,129) i")
            .await.map_err(db_error)?;
        let dir = tempfile::tempdir().unwrap();
        let files = Files::default();
        let target = dir.path().join("script.csv");
        let ticket = files.register("tab", target.clone());
        let mut csv = files.take("tab", ticket["id"].as_str().unwrap())?;
        let mut budget = Budget::default();
        budget.rows = 1;
        let response = script(
            &client,
            "SELECT n, label FROM temp_export ORDER BY n DESC",
            &mut csv,
            &Control::default(),
            &mut budget,
        )
        .await?;
        assert_eq!(response["rows"], json!([["-1.2500", "=x"]]));
        assert_eq!(response["rowCount"], 129);
        assert_eq!(response["truncated"], true);
        csv.seal()?;
        assert!(!target.exists());
        client.batch_execute("COMMIT").await.map_err(db_error)?;
        csv.publish_committed()?;
        let text = fs::read_to_string(&target).unwrap();
        assert_eq!(text.lines().count(), 130);
        assert!(text.starts_with("\u{feff}\"n\",\"label\"\r\n\"-1.2500\",\"'=x\"\r\n"));
        Ok(())
    }
}
