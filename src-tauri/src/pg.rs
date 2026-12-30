//! Native PostgreSQL backend for the isolated, read-only workbench.
mod catalog;
mod query;
mod rows;

use serde_json::{json, Value};
use std::{net::IpAddr, time::Duration};
use tokio_postgres::{config::SslMode, types::ToSql, Client, Config, Error, NoTls};

pub type Result<T> = std::result::Result<T, String>;

fn db_error(error: Error) -> String {
    match error.as_db_error() {
        Some(db) => format!("{} [{}]", db.message(), db.code().code()),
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

fn connection_config(value: &Value, database: &str) -> Result<Config> {
    if value["tool"] != "postgres" {
        return Err("此原型仅支持 PostgreSQL。".into());
    }
    if value["tls"] != false || value["ssh"] != false {
        return Err("当前原型不支持 TLS 或 SSH，未发起连接。".into());
    }
    let host = value["host"].as_str().unwrap_or("").trim();
    // Do not resolve hostnames on the plaintext connection path.
    let host = if host.eq_ignore_ascii_case("localhost") {
        "127.0.0.1".to_string()
    } else {
        host.parse::<IpAddr>()
            .ok()
            .filter(IpAddr::is_loopback)
            .ok_or("当前原型仅支持本机 PostgreSQL，请使用 localhost、127.0.0.1 或 ::1。")?
            .to_string()
    };
    let port = value["port"]
        .as_u64()
        .and_then(|p| u16::try_from(p).ok())
        .filter(|p| *p > 0)
        .ok_or("无效的端口号。")?;
    let user = name(value, "username")?;
    if database.is_empty() || database.len() > 63 || database.contains('\0') {
        return Err("无效的数据库名称。".into());
    }
    let mut config = Config::new();
    config
        .host(&host)
        .port(port)
        .user(user)
        .dbname(database)
        .password(value["password"].as_str().unwrap_or(""))
        .application_name("DevTools Workbench (Tauri Preview)")
        .connect_timeout(Duration::from_secs(8))
        .ssl_mode(SslMode::Disable);
    Ok(config)
}

pub fn validate_profile(value: &Value) -> Result<()> {
    let database = value["database"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("postgres");
    connection_config(value, database).map(|_| ())
}

pub async fn connect(value: &Value, database: Option<&str>) -> Result<Client> {
    let selected = database
        .or_else(|| value["database"].as_str())
        .filter(|s| !s.is_empty());
    let mut config = connection_config(value, selected.unwrap_or("postgres"))?;
    let (client, connection) = tokio::time::timeout(Duration::from_secs(8), async {
        match config.connect(NoTls).await {
            Err(e)
                if selected.is_none()
                    && matches!(e.code().map(|c| c.code()), Some("3D000" | "42501")) =>
            {
                config.dbname("template1").connect(NoTls).await
            }
            result => result,
        }
    })
    .await
    .map_err(|_| "连接 PostgreSQL 超时。")?
    .map_err(db_error)?;
    tokio::spawn(async move {
        let _ = connection.await;
    });
    client.batch_execute("SET statement_timeout = 30000; SET default_transaction_read_only = on; SET idle_in_transaction_session_timeout = 45000")
        .await.map_err(db_error)?;
    Ok(client)
}

pub async fn set_schema(client: &Client, schema: &str) -> Result<()> {
    let found = client.query_opt(
        "SELECT pg_catalog.set_config('search_path', pg_catalog.quote_ident(nspname), false)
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

// The caller serializes operations on each client and discards it on interrupted IPC.
pub async fn run(client: &Client, action: &str, input: &Value) -> Result<Value> {
    if let Err(error) = client
        .batch_execute("BEGIN READ ONLY; SET LOCAL statement_timeout = 30000")
        .await
    {
        // Cancellation can race the initial SET and leave a failed transaction.
        let _ = client.batch_execute("ROLLBACK").await;
        return Err(db_error(error));
    }
    let response = match action {
        "databases" => databases(client).await,
        "query" | "script" | "explain" => query::execute(client, action, input).await,
        "rows" => rows::browse(client, input).await,
        "schemas" | "objects" | "completion" | "completionColumns" | "details" | "ddl" => {
            catalog::lookup(client, action, input).await
        }
        _ => Err("当前原型仅支持只读查询和对象浏览。".into()),
    };
    // Also reset settings changed by SQL functions. No user SQL controls transaction boundaries.
    client.batch_execute("ROLLBACK").await.map_err(db_error)?;
    response
}

#[cfg(test)]
mod tests;
