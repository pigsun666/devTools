//! Table editor, CSV import and DDL for the PostgreSQL workspace.
mod data;
mod design;
#[cfg(test)]
mod tests;

use super::{db_error, name, quote, Control, Result};
use serde_json::{json, Value};
use tokio_postgres::Client;

struct Table<'a> {
    schema: &'a str,
    table: &'a str,
    sql: String,
}

impl<'a> Table<'a> {
    fn parse(input: &'a Value) -> Result<Self> {
        let schema = name(input, "schema")?;
        let table = name(input, "table")?;
        Ok(Self {
            schema,
            table,
            sql: format!("{}.{}", quote(schema), quote(table)),
        })
    }
}

fn list<'a>(input: &'a Value, key: &str, max: usize) -> Result<&'a [Value]> {
    input[key]
        .as_array()
        .filter(|items| (1..=max).contains(&items.len()))
        .map(Vec::as_slice)
        .ok_or_else(|| format!("{key} 的数量应在 1 到 {max} 之间。"))
}

pub async fn run(
    client: &Client,
    action: &str,
    input: &Value,
    in_transaction: bool,
    control: &Control,
) -> Result<Value> {
    control.check()?;
    let table = Table::parse(input)?;
    match action {
        "design" => match input.get("apply") {
            None | Some(Value::Bool(false)) => {
                return design::run(client, &table, input, false, control).await
            }
            Some(Value::Bool(true)) if in_transaction => {
                return Err("请先结束当前事务，再应用表结构变更。".into())
            }
            Some(Value::Bool(true)) => {}
            _ => return Err("表结构操作参数无效。".into()),
        },
        "tableCommand" if in_transaction => return Err("请先结束当前事务。".into()),
        "importCsv" if in_transaction => return Err("请先结束当前事务，再导入 CSV。".into()),
        "update" | "mutate" | "importRows" | "importCsv" | "tableCommand" => {}
        _ => return Err("未知的 PostgreSQL 写入操作。".into()),
    }

    // A failed batch must never abort the user's surrounding transaction.
    let (begin, finish, undo) = if in_transaction {
        (
            "SAVEPOINT devtools_batch",
            "RELEASE SAVEPOINT devtools_batch",
            "ROLLBACK TO SAVEPOINT devtools_batch; RELEASE SAVEPOINT devtools_batch",
        )
    } else {
        ("BEGIN", "COMMIT", "ROLLBACK")
    };
    // Even an interrupted BEGIN can leave a transaction open. A failed SAVEPOINT,
    // however, did not establish a scope we can safely undo in the user's transaction.
    let mut rollback = !in_transaction;
    let result = async {
        client.batch_execute(begin).await.map_err(db_error)?;
        rollback = true;
        control.check()?;
        let response = match action {
            "design" => design::run(client, &table, input, true, control).await,
            "tableCommand" => table_command(client, &table, input, control).await,
            "importCsv" => data::import_csv(client, &table, input, control).await,
            _ => data::mutate(client, &table, action, input, control).await,
        };
        control.check()?;
        let response = response?;
        // CSV reports the source line as a structured result while rolling back every row.
        if response.get("failed").is_none() {
            // A late cancel cannot undo an acknowledged COMMIT or a released savepoint.
            control.finishing()?;
            client.batch_execute(finish).await.map_err(db_error)?;
            rollback = false;
        }
        Ok(response)
    }
    .await;
    if rollback {
        // Do not send a new cancellation request while cleanup itself is running.
        let _ = control.finishing();
        client.batch_execute(undo).await.map_err(|_| {
            control.discard();
            "无法确认事务已回滚。请断开并重新连接数据库。".to_owned()
        })?;
    }
    result
}

async fn table_command(
    client: &Client,
    table: &Table<'_>,
    input: &Value,
    control: &Control,
) -> Result<Value> {
    let operation = input["operation"].as_str().ok_or("无效的表操作。")?;
    let kind: String = client
        .query_opt(
            "SELECT c.relkind::text FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p')",
            &[&table.schema, &table.table],
        )
        .await
        .map_err(db_error)?
        .ok_or("目标表不存在，或不支持此操作。")?
        .get(0);
    if kind == "p" && matches!(operation, "delete" | "truncate" | "drop") {
        return Err("此操作仅针对单张表。请选择具体分区。".into());
    }
    let source = &table.sql;
    let sql = match operation {
        "rename" | "duplicate" => {
            let destination = name(input, "name")?;
            if destination == table.table {
                return Err("请输入与原表不同的名称。".into());
            }
            let destination = quote(destination);
            if operation == "rename" {
                format!("ALTER TABLE {source} RENAME TO {destination}")
            } else {
                format!(
                    "CREATE TABLE {}.{destination} (LIKE {source} INCLUDING ALL)",
                    quote(table.schema)
                )
            }
        }
        "delete" => format!("DELETE FROM ONLY {source}"),
        "truncate" => format!("TRUNCATE TABLE ONLY {source} CONTINUE IDENTITY RESTRICT"),
        "drop" => format!("DROP TABLE {source} RESTRICT"),
        _ => return Err("无效的表操作。".into()),
    };
    control.check()?;
    let count = client.execute(sql.as_str(), &[]).await.map_err(db_error)?;
    Ok(json!({ "rowCount": (operation == "delete").then_some(count) }))
}
