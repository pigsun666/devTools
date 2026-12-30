use super::{db_error, Client, Result, ToSql, Value};
use futures_util::TryStreamExt;
use serde_json::json;
use std::pin::pin;
use tokio_postgres::{types::Type, SimpleQueryMessage};

const MAX_ROWS: usize = 10_000;
const MAX_BYTES: usize = 16 * 1024 * 1024;
const MAX_SQL: usize = 1024 * 1024;

pub(super) struct Budget {
    pub(super) rows: usize,
    bytes: usize,
}

impl Default for Budget {
    fn default() -> Self {
        Self {
            rows: MAX_ROWS,
            bytes: MAX_BYTES,
        }
    }
}

impl Budget {
    fn keep(&mut self, row: &Value) -> bool {
        if self.rows == 0 || self.bytes == 0 {
            return false;
        }
        let size = serde_json::to_vec(row).map_or(usize::MAX, |v| v.len());
        if size > self.bytes {
            self.bytes = 0;
            return false;
        }
        self.rows -= 1;
        self.bytes -= size;
        true
    }
}

// The renderer supplies statement boundaries for scripts, but never the permission check.
// The server's extended protocol separately enforces exactly one statement per execution.
fn keyword(mut text: &str) -> &str {
    loop {
        text = text.trim_start_matches([' ', '\t', '\n', '\r', '\x0c']);
        if let Some(rest) = text.strip_prefix("--") {
            text = &rest[rest.find(['\r', '\n']).unwrap_or(rest.len())..];
        } else if let Some(rest) = text.strip_prefix("/*") {
            let mut depth = 1;
            let bytes = rest.as_bytes();
            let mut pos = 0;
            while depth > 0 {
                match bytes.get(pos..pos + 2) {
                    Some(b"/*") => {
                        depth += 1;
                        pos += 2;
                    }
                    Some(b"*/") => {
                        depth -= 1;
                        pos += 2;
                    }
                    Some(_) => pos += 1,
                    None => return "",
                }
            }
            text = &rest[pos..];
        } else {
            return &text[..text
                .bytes()
                .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'$')
                .count()];
        }
    }
}

fn cell(value: Option<&str>, typ: Option<&Type>) -> Value {
    let Some(s) = value else { return Value::Null };
    // Grid cells, bigints and decimals stay as returned by PostgreSQL to avoid precision loss.
    match typ {
        Some(&Type::BOOL) => Value::Bool(s == "t"),
        Some(&Type::INT2 | &Type::INT4 | &Type::FLOAT4 | &Type::FLOAT8) => {
            serde_json::from_str(s).unwrap_or_else(|_| Value::String(s.into()))
        }
        _ => Value::String(s.into()),
    }
}

fn result(headers: Vec<String>, rows: Vec<Value>, count: u64, command: &str) -> Value {
    let truncated = rows.len() as u64 != count;
    let mut output =
        json!({"rowCount":count, "command":command, "truncated":truncated, "transaction":false});
    output["headers"] = headers.into();
    output["rows"] = Value::Array(rows);
    output
}

// A cursor keeps bind parameters and a one-statement boundary while allowing text-format
// FETCH for arbitrary extension types, arrays, timestamps and duplicate column names.
pub(super) async fn read_cursor(
    client: &Client,
    sql: &str,
    params: &[&(dyn ToSql + Sync)],
    types: &[Type],
    budget: &mut Budget,
) -> Result<Value> {
    client
        .execute(
            &format!("DECLARE workbench_preview NO SCROLL CURSOR FOR {sql}"),
            params,
        )
        .await
        .map_err(db_error)?;
    let mut headers = Vec::new();
    let mut rows = Vec::new();
    let mut seen = 0_u64;
    let fetch = format!("FETCH FORWARD {} FROM workbench_preview", budget.rows + 1);
    let mut stream = pin!(client.simple_query_raw(&fetch).await.map_err(db_error)?);
    while let Some(message) = stream.try_next().await.map_err(db_error)? {
        match message {
            SimpleQueryMessage::RowDescription(columns) => {
                headers = columns.iter().map(|c| c.name().to_owned()).collect();
            }
            SimpleQueryMessage::Row(row) => {
                seen += 1;
                if budget.rows == 0 || budget.bytes == 0 {
                    continue;
                }
                let values = Value::Array(
                    (0..row.len())
                        .map(|i| cell(row.get(i), types.get(i)))
                        .collect(),
                );
                if budget.keep(&values) {
                    rows.push(values);
                }
            }
            _ => {}
        }
    }
    if seen > rows.len() as u64 {
        seen += client
            .execute("MOVE FORWARD ALL FROM workbench_preview", &[])
            .await
            .map_err(db_error)?;
    }
    client
        .batch_execute("CLOSE workbench_preview")
        .await
        .map_err(db_error)?;
    Ok(result(headers, rows, seen, "SELECT"))
}

async fn read(client: &Client, sql: &str, explain: bool, budget: &mut Budget) -> Result<Value> {
    let command = keyword(sql).to_ascii_uppercase();
    if !matches!(
        command.as_str(),
        "SELECT" | "WITH" | "TABLE" | "VALUES" | "SHOW"
    ) {
        return Err("只读原型仅允许 SELECT、WITH、TABLE、VALUES 和 SHOW。".into());
    }
    if explain || command == "SHOW" {
        let text = if explain {
            format!("EXPLAIN (FORMAT TEXT) {sql}")
        } else {
            sql.to_owned()
        };
        let statement = client.prepare(&text).await.map_err(db_error)?;
        let headers = statement
            .columns()
            .iter()
            .map(|c| c.name().to_string())
            .collect();
        let mut rows = Vec::new();
        let entries = client.query(&statement, &[]).await.map_err(db_error)?;
        for row in &entries {
            let values = (0..row.len())
                .map(|index| row.try_get::<_, Option<String>>(index))
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(db_error)?;
            let values = json!(values);
            if !budget.keep(&values) {
                break;
            }
            rows.push(values);
        }
        return Ok(result(
            headers,
            rows,
            entries.len() as u64,
            if explain { "EXPLAIN" } else { "SHOW" },
        ));
    }
    let statement = client.prepare(sql).await.map_err(db_error)?;
    let types: Vec<_> = statement
        .columns()
        .iter()
        .map(|c| c.type_().clone())
        .collect();
    read_cursor(client, sql, &[], &types, budget).await
}

pub(super) async fn execute(client: &Client, action: &str, input: &Value) -> Result<Value> {
    let sql = input["sql"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= MAX_SQL)
        .ok_or("请输入不超过 1 MiB 的查询。")?;
    if input["analyze"] == true || !input["destinationId"].is_null() {
        return Err("此原型不支持 ANALYZE 或导出脚本。".into());
    }
    let mut budget = Budget::default();
    if action != "script" {
        return read(client, sql, action == "explain", &mut budget).await;
    }
    let single = [json!({"text":sql, "line":1})];
    let statements = input["statements"]
        .as_array()
        .map_or(&single[..], Vec::as_slice);
    if statements.is_empty()
        || statements.len() > 100
        || statements
            .iter()
            .map(|item| item["text"].as_str().map_or(0, str::len))
            .sum::<usize>()
            > MAX_SQL
    {
        return Err("每次请运行 1 至 100 条只读查询，合计不超过 1 MiB。".into());
    }
    let mut results = Vec::with_capacity(statements.len());
    let line_offset = input["lineOffset"].as_u64().unwrap_or(0);
    for (index, item) in statements.iter().enumerate() {
        let line = line_offset.saturating_add(item["line"].as_u64().unwrap_or(1));
        let text = item["text"].as_str().ok_or("查询格式错误。")?;
        results.push(
            read(client, text, false, &mut budget)
                .await
                .map_err(|e| format!("第 {} 条（第 {line} 行）执行失败：{e}", index + 1))?,
        );
    }
    let mut output = json!({"statementCount":results.len(), "transaction":false,
        "catalogChanged":false, "outcome":"rolledBack"});
    output["results"] = Value::Array(results);
    Ok(output)
}
