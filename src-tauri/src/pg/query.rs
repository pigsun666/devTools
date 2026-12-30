use super::{db_error, quote, Client, Control, Result, Scope, ToSql, Value};
use futures_util::TryStreamExt;
use regex::Regex;
use serde_json::json;
use std::pin::pin;
use std::sync::LazyLock;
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
    pub(super) fn keep(&mut self, row: &Value) -> bool {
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
fn skip_comments(mut text: &str) -> &str {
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
            return text;
        }
    }
}

fn keyword(sql: &str) -> &str {
    let text = skip_comments(sql);
    &text[..text
        .bytes()
        .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'$')
        .count()]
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

pub(super) fn result(headers: Vec<String>, rows: Vec<Value>, count: u64, command: &str) -> Value {
    let truncated = !headers.is_empty() && rows.len() as u64 != count;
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

// Resolve only a simple unqualified SELECT. A schema chosen in the editor,
// existing search_path entries and explicit qualifications always take precedence.
fn relation(sql: &str) -> Option<(&str, String, &str)> {
    const NAME: &str = r#"(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z_0-9$]*)"#;
    static SELECT: LazyLock<Regex> = LazyLock::new(|| {
        let column = format!(r"(?:(?:{NAME})\s*\.\s*)?(?:\*|{NAME})");
        let item = format!(r"(?:COUNT\s*\(\s*\*\s*\)|{column})(?:\s+AS\s+{NAME})?");
        Regex::new(&format!(
            r"(?is)^(\s*SELECT\s+(?:DISTINCT\s+)?{item}(?:\s*,\s*{item})*\s+FROM\s+)({NAME})(.*)$"
        ))
        .unwrap()
    });
    static TAIL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(&format!(
        r"(?is)^(?:\s+(?:AS\s+)?{NAME})?(?:\s+(?:WHERE|GROUP\s+BY|HAVING|ORDER\s+BY|LIMIT|OFFSET|FETCH)\b[^;]*)?\s*;?\s*$")).unwrap()
    });
    static COMPLEX: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?i)\b(?:SELECT|JOIN|UNION|INTERSECT|EXCEPT|FOR\s+(?:NO\s+KEY\s+UPDATE|KEY\s+SHARE|UPDATE|SHARE))\b").unwrap()
    });
    let (_, [before, raw, after]) = SELECT.captures(sql)?.extract();
    if !TAIL.is_match(after)
        || COMPLEX.is_match(after)
        || matches!(raw.to_ascii_uppercase().as_str(), "ONLY" | "LATERAL")
    {
        return None;
    }
    let name = if raw.starts_with('"') {
        raw[1..raw.len() - 1].replace("\"\"", "\"")
    } else {
        raw.to_ascii_lowercase()
    };
    (name.len() <= 63).then_some((before, name, after))
}

async fn resolve(client: &Client, sql: &str) -> Result<Option<(String, String)>> {
    let Some((before, name, after)) = relation(sql) else {
        return Ok(None);
    };
    let candidates=client.query(
        "SELECT n.nspname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relname = $2 AND c.relkind IN ('r','p','v','m','f') AND n.nspname <> 'information_schema'
           AND pg_catalog.left(n.nspname,3) <> 'pg_' AND pg_catalog.has_schema_privilege(n.oid,'USAGE')
           AND pg_catalog.to_regclass($1) IS NULL ORDER BY n.nspname LIMIT 6",
        &[&quote(&name),&name]).await.map_err(db_error)?;
    let names: Vec<_> = candidates
        .iter()
        .take(5)
        .map(|row| format!("{}.{}", quote(row.get(0)), quote(&name)))
        .collect();
    match names.as_slice() {
        [] => Ok(None),
        [table] => Ok(Some((format!("{before}{table}{after}"), table.clone()))),
        _ => Err(format!(
            "找到同名表「{name}」，请明确表名或选择 Schema：{}{}。",
            names.join("、"),
            if candidates.len() > 5 { "等" } else { "" }
        )),
    }
}

fn checked_sql(input: &Value) -> Result<&str> {
    input["sql"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= MAX_SQL && !s.contains('\0'))
        .ok_or_else(|| "请输入不超过 1 MiB 的 SQL。".into())
}

fn check_command(command: &str, restricted: bool) -> Result<()> {
    match command {
        "" => Err("请输入要执行的 SQL 语句。".into()),
        "BEGIN" | "START" | "COMMIT" | "END" | "ABORT" | "ROLLBACK" | "PREPARE" => {
            Err("请使用工作区的事务操作，或将事务控制语句成对放在脚本首尾。".into())
        }
        "SELECT" | "WITH" | "TABLE" | "VALUES" | "SHOW" => Ok(()),
        _ if restricted => Err(format!("只读模式不允许执行 {command}。")),
        _ => Ok(()),
    }
}

async fn stream(
    client: &Client,
    sql: &str,
    manual: bool,
    budget: &mut Budget,
    control: &Control,
) -> Result<Value> {
    let command = keyword(sql).to_ascii_uppercase();
    // Parse before execution: PostgreSQL rejects a second command and supplies
    // the types needed to preserve duplicate names, arrays and numeric precision.
    let statement = client.prepare(sql).await.map_err(db_error)?;
    control.check()?;
    let mut headers = Vec::new();
    let mut rows = Vec::new();
    let mut count = 0;
    if statement.columns().is_empty() {
        count = client.execute(&statement, &[]).await.map_err(db_error)?;
    } else {
        let mut stream = pin!(client.simple_query_raw(sql).await.map_err(db_error)?);
        while let Some(message) = stream.try_next().await.map_err(db_error)? {
            // On Cancel, keep draining to the server's final status under the
            // workspace deadline. No rows are retained after cancellation.
            if control.check().is_err() {
                continue;
            }
            match message {
                SimpleQueryMessage::RowDescription(cols) => {
                    headers = cols.iter().map(|c| c.name().to_owned()).collect()
                }
                SimpleQueryMessage::Row(row) => {
                    count += 1;
                    if budget.rows == 0 || budget.bytes == 0 {
                        continue;
                    }
                    let row = Value::Array(
                        (0..row.len())
                            .map(|i| {
                                cell(row.get(i), statement.columns().get(i).map(|c| c.type_()))
                            })
                            .collect(),
                    );
                    if budget.keep(&row) {
                        rows.push(row);
                    }
                }
                SimpleQueryMessage::CommandComplete(affected) => count = count.max(affected),
                _ => {}
            }
        }
    }
    if !statement.columns().is_empty() {
        control.check()?;
    }
    let mut output = result(
        headers,
        rows,
        count,
        match command.as_str() {
            "TABLE" | "VALUES" | "WITH" => "SELECT",
            _ => &command,
        },
    );
    output["transaction"] = json!(manual);
    Ok(output)
}

impl Scope {
    pub(super) async fn query(
        &mut self,
        client: &Client,
        action: &str,
        input: &Value,
        control: &Control,
    ) -> Result<Value> {
        let sql = checked_sql(input)?;
        let command = keyword(sql).to_ascii_uppercase();
        let analyze = input["analyze"] == true;
        check_command(&command, self.restricted())?;
        if self.restricted() && analyze {
            return Err("只读模式仅允许查询和普通执行计划。".into());
        }
        let manual = self.transaction.is_some();
        // Pin a pooled connection for every schema-scoped statement. Unscoped
        // writable commands like VACUUM may require PostgreSQL autocommit.
        let scoped = !manual
            && (self.read_only
                || self.schema.is_some()
                || matches!(
                    command.as_str(),
                    "SELECT"
                        | "SHOW"
                        | "WITH"
                        | "VALUES"
                        | "TABLE"
                        | "INSERT"
                        | "UPDATE"
                        | "DELETE"
                        | "MERGE"
                ));
        let response = async {
            if scoped {
                self.begin(client, None).await?;
            }
            let resolved = if input["autoSchema"] == true
                && self.schema.is_none()
                && !manual
                && command == "SELECT"
                && !analyze
            {
                resolve(client, sql).await?
            } else {
                None
            };
            let statement = resolved.as_ref().map_or(sql, |(text, _)| text.as_str());
            let explain;
            let text = if action == "explain" {
                explain = format!(
                    "EXPLAIN ({}FORMAT TEXT) {statement}",
                    if analyze { "ANALYZE, " } else { "" }
                );
                &explain
            } else {
                statement
            };
            control.check()?;
            let mut output = stream(client, text, manual, &mut Budget::default(), control).await?;
            if let Some((_, name)) = resolved {
                output["resolvedRelation"] = json!(name);
            }
            Ok(output)
        }
        .await;
        if scoped {
            if response.is_err() || self.read_only {
                self.rollback(client).await?;
            } else if let Err(e) = control.finishing() {
                self.rollback(client).await?;
                return Err(e);
            } else {
                self.commit(client).await?;
            }
        }
        response
    }
}

mod script;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unqualified_selects_only() {
        assert_eq!(
            relation("SELECT COUNT(*) AS n FROM \"A\"\"b\" WHERE id > 0;")
                .unwrap()
                .1,
            "A\"b"
        );
        for sql in [
            "SELECT * FROM public.orders",
            "SELECT * FROM foo JOIN bar ON true",
            "SELECT * FROM a WHERE x IN (SELECT 1)",
            "SELECT * FROM foo FOR UPDATE",
        ] {
            assert!(relation(sql).is_none(), "{sql}");
        }
    }
}
