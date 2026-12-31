//! Native PostgreSQL backend for the isolated Tauri workbench.
mod catalog;
pub mod export;
mod query;
mod rows;
pub(crate) mod transport;
mod write;

use crate::files::Csv;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU8, Ordering};
use tokio_postgres::{types::ToSql, Client, Error};
pub use transport::{cancel, connect, public_error, validate_profile};

pub type Result<T> = std::result::Result<T, String>;

pub(crate) fn db_error(error: Error) -> String {
    match error.as_db_error() {
        Some(db) => {
            let pos = match db.position() {
                Some(tokio_postgres::error::ErrorPosition::Original(n)) => format!(" 位置 {n}"),
                _ => String::new(),
            };
            format!("{} [{}]{pos}", db.message(), db.code().code())
        }
        None => match std::error::Error::source(&error) {
            Some(cause) => format!("PostgreSQL 连接或查询失败：{error}（{cause}）"),
            None => format!("PostgreSQL 连接或查询失败：{error}"),
        },
    }
}

fn name<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value[key]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 63 && !s.contains('\0'))
        .ok_or_else(|| format!("无效的 PostgreSQL 标识符：{key}"))
}

fn quote(identifier: &str) -> String {
    format!("\"{}\"", identifier.replace('"', "\"\""))
}

pub async fn set_schema(client: &Client, schema: &str) -> Result<()> {
    let found = client.query_opt(
        "SELECT pg_catalog.set_config('search_path', pg_catalog.quote_ident(nspname), true)
         FROM pg_catalog.pg_namespace WHERE nspname = $1 AND pg_catalog.has_schema_privilege(oid, 'USAGE')",
        &[&schema]
    ).await.map_err(db_error)?;
    found.ok_or("未找到 Schema 或当前用户无 USAGE 权限。")?;
    Ok(())
}

pub async fn databases(client: &Client) -> Result<Value> {
    let rows = client.query(
        "SELECT datname FROM pg_catalog.pg_database
         WHERE datallowconn AND NOT datistemplate AND pg_catalog.has_database_privilege(oid, 'CONNECT')
         ORDER BY datname", &[]
    ).await.map_err(db_error)?;
    Ok(Value::Array(
        rows.iter().map(|row| Value::String(row.get(0))).collect(),
    ))
}

// Only static, internal catalog queries use this projection. Preserve metadata arrays,
// booleans and NULL without coupling the wire format to a Rust struct for every panel.
async fn metadata(client: &Client, sql: &str, args: &[&(dyn ToSql + Sync)]) -> Result<Vec<Value>> {
    let statement = format!("SELECT pg_catalog.row_to_json(item)::text FROM ({sql}) AS item");
    let rows = client.query(&statement, args).await.map_err(db_error)?;
    rows.iter()
        .map(|row| serde_json::from_str(row.get::<_, &str>(0)).map_err(|e| e.to_string()))
        .collect()
}

// The task is paused while the native cancellation request is in flight. Once
// COMMIT starts we must report its actual outcome, even on a late Cancel.
#[derive(Default)]
pub struct Control(AtomicU8);
impl Control {
    pub fn check(&self) -> Result<()> {
        if self.0.load(Ordering::Acquire) == 1 {
            return Err("操作已取消。".into());
        }
        Ok(())
    }
    pub fn finishing(&self) -> Result<()> {
        self.0
            .compare_exchange(0, 2, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| ())
            .map_err(|_| "操作已取消。".into())
    }
    pub fn discard(&self) {
        self.0.store(3, Ordering::Release);
    }
    pub fn discarded(&self) -> bool {
        self.0.load(Ordering::Acquire) == 3
    }
    pub fn cancel(&self) -> bool {
        self.0
            .compare_exchange(0, 1, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Transaction {
    ReadOnly,
    Writable,
}

pub struct Scope {
    pub read_only: bool,
    schema: Option<String>,
    transaction: Option<Transaction>,
    pub broken: bool,
}

impl Scope {
    pub fn in_transaction(&self) -> bool {
        self.transaction.is_some()
    }

    pub fn new(read_only: bool, schema: Option<&str>) -> Self {
        Self {
            read_only,
            schema: schema.map(str::to_owned),
            transaction: None,
            broken: false,
        }
    }
    fn restricted(&self) -> bool {
        self.read_only || self.transaction == Some(Transaction::ReadOnly)
    }
    async fn configure(&self, client: &Client) -> Result<()> {
        client
            .batch_execute("SET LOCAL statement_timeout = 30000")
            .await
            .map_err(db_error)?;
        if let Some(schema) = &self.schema {
            set_schema(client, schema).await?;
        }
        Ok(())
    }
    async fn begin(&self, client: &Client, explicit: Option<&str>) -> Result<()> {
        if let Some(sql) = explicit {
            // The extended protocol rejects multiple commands even in a forged IPC payload.
            client.execute(sql, &[]).await.map_err(db_error)?;
            if self.read_only {
                client
                    .batch_execute("SET TRANSACTION READ ONLY")
                    .await
                    .map_err(db_error)?;
            }
        } else {
            client
                .batch_execute(if self.read_only {
                    "BEGIN READ ONLY"
                } else {
                    "BEGIN"
                })
                .await
                .map_err(db_error)?;
        }
        self.configure(client).await
    }
    async fn rollback(&mut self, client: &Client) -> Result<()> {
        client.batch_execute("ROLLBACK").await.map_err(|e| {
            self.broken = true;
            format!("回滚未确认，请重新连接并核对事务状态。{}", db_error(e))
        })
    }
    async fn commit(&mut self, client: &Client) -> Result<()> {
        if let Err(e) = client.batch_execute("COMMIT").await {
            self.rollback(client).await?;
            return Err(format!(
                "提交事务失败，请核对事务最终状态，避免重复执行。{}",
                db_error(e)
            ));
        }
        Ok(())
    }
    async fn transaction(
        &mut self,
        client: &Client,
        input: &Value,
        control: &Control,
    ) -> Result<Value> {
        let operation = input["operation"].as_str().ok_or("缺少事务操作。")?;
        if operation == "begin" {
            if self.transaction.is_some() {
                return Err("已有一个打开的事务。".into());
            }
            if let Err(e) = self.begin(client, None).await.and_then(|_| control.check()) {
                self.rollback(client).await?;
                return Err(e);
            }
            self.transaction = Some(if self.read_only {
                Transaction::ReadOnly
            } else {
                Transaction::Writable
            });
            return Ok(json!({"transaction":true}));
        }
        if self.transaction.is_none() {
            return Err("当前没有打开的事务。".into());
        }
        match operation {
            "rollback" => {
                control.finishing()?;
                self.rollback(client).await?;
            }
            "commit" => {
                if self.read_only && self.transaction == Some(Transaction::Writable) {
                    return Err("只读模式下请回滚已打开的写事务。".into());
                }
                // tokio-postgres only exposes a row count for CommandComplete.
                // Check the failed-transaction state before COMMIT becomes a silent ROLLBACK.
                if let Err(e) = client.batch_execute("SELECT 1").await {
                    if e.code().map(|c| c.code()) != Some("25P02") {
                        return Err(db_error(e));
                    }
                    control.finishing()?;
                    self.rollback(client).await?;
                    self.transaction = None;
                    return Ok(json!({"transaction":false,"outcome":"rolledBack"}));
                }
                control.finishing()?;
                self.transaction = None;
                if let Err(e) = self.commit(client).await {
                    // The UI cannot assume a manual transaction survived a failed commit.
                    self.broken = true;
                    return Err(e);
                }
            }
            _ => return Err("无效的事务操作。".into()),
        }
        self.transaction = None;
        Ok(json!({"transaction":false}))
    }

    pub async fn run(
        &mut self,
        client: &Client,
        action: &str,
        input: &Value,
        control: &Control,
        output: Option<Csv>,
    ) -> Result<Value> {
        control.check()?;
        if action == "transaction" {
            return self.transaction(client, input, control).await;
        }
        if self.read_only && self.transaction == Some(Transaction::Writable) {
            return Err("请先回滚已打开的写事务。".into());
        }
        let manual = self.transaction.is_some();
        match action {
            "databases" => databases(client).await,
            "schemas" | "objects" | "completion" | "completionColumns" | "details" | "ddl" => {
                catalog::lookup(client, action, input).await
            }
            "query" | "explain" => self.query(client, action, input, control).await,
            "script" => self.script(client, input, control, output).await,
            "rows" => {
                let result = async {
                    if !manual {
                        self.begin(client, None).await?;
                    }
                    control.check()?;
                    let mut grid = rows::browse(client, input).await?;
                    grid["transaction"] = json!(manual);
                    Ok(grid)
                }
                .await;
                if !manual {
                    self.rollback(client).await?;
                }
                result
            }
            "design" | "tableCommand" | "update" | "mutate" | "importRows" | "importCsv" => {
                let preview = action == "design" && input["apply"] != true;
                if self.restricted() && !preview {
                    return Err("当前连接为只读。".into());
                }
                write::run(client, action, input, manual, control).await
            }
            _ => Err("不支持的 PostgreSQL 操作。".into()),
        }
    }
}

// Catalog requests are intentionally separate from writable workspace sessions.
pub async fn run(client: &Client, action: &str, input: &Value) -> Result<Value> {
    Scope::new(true, None)
        .run(client, action, input, &Control::default(), None)
        .await
}

#[cfg(test)]
mod tests;
