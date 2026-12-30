//! Redis sessions use a dedicated logical database and never reuse a CLI connection.
mod connection;
mod editor;
mod metrics;
mod scan;
#[cfg(test)]
mod tests;

use crate::pg::Result;
use connection::Pool;
use redis::{cmd, Value as Reply};
use scan::Search;
use serde_json::{json, Value};
use tokio::sync::Mutex;

pub struct Redis(Mutex<Database>);
struct Database {
    pool: Pool,
    search: Search,
}

fn database(cfg: &Value) -> Result<i64> {
    let s = cfg["database"].as_str().unwrap_or("");
    if s.is_empty() {
        return Ok(0);
    }
    if s.len() > 6 || !s.bytes().all(|b| b.is_ascii_digit()) {
        return Err("Redis 数据库编号应为 0 至 999999。".into());
    }
    s.parse().map_err(|_| "数据库编号无效。".into())
}
pub fn validate(cfg: &Value) -> Result<()> {
    let db = database(cfg)?;
    if cfg["redisCluster"] == true && (db != 0 || cfg["ssh"] == true) {
        return Err("Redis 集群仅支持 DB 0，暂不支持 SSH。".into());
    }
    Ok(())
}
fn key(v: &Value) -> Result<&str> {
    v.as_str()
        .filter(|s| s.len() <= 4096)
        .ok_or_else(|| "键名无效或超过 4096 字节。".into())
}
fn reply(v: Reply) -> Value {
    match v {
        Reply::Okay => json!("OK"),
        Reply::SimpleString(s) => json!(s),
        Reply::Int(n) => json!(n),
        Reply::BulkString(b) => json!(String::from_utf8_lossy(&b)),
        Reply::Array(a) => Value::Array(a.into_iter().map(reply).collect()),
        Reply::Nil => Value::Null,
        other => json!(format!("{other:?}")),
    }
}
async fn command(pool: &mut Pool, input: &Value, read_only: bool) -> Result<Value> {
    let args = input["args"]
        .as_array()
        .filter(|a| (1..=100).contains(&a.len()))
        .ok_or("请输入命令。")?
        .iter()
        .map(|v| {
            v.as_str()
                .filter(|s| s.len() <= 65536)
                .ok_or("无效的命令参数。")
        })
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let name = args[0].to_ascii_uppercase();
    let op = name.as_str();
    if !op.as_bytes().first().is_some_and(u8::is_ascii_uppercase)
        || !op
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.".contains(&b))
        || matches!(
            op,
            "MONITOR"
                | "SUBSCRIBE"
                | "SSUBSCRIBE"
                | "PSUBSCRIBE"
                | "UNSUBSCRIBE"
                | "SUNSUBSCRIBE"
                | "PUNSUBSCRIBE"
                | "MULTI"
                | "EXEC"
                | "DISCARD"
                | "WATCH"
                | "UNWATCH"
                | "SHUTDOWN"
                | "SYNC"
                | "PSYNC"
                | "HELLO"
                | "RESET"
                | "BLPOP"
                | "BRPOP"
                | "BRPOPLPUSH"
                | "BLMOVE"
                | "BLMPOP"
                | "BZPOPMIN"
                | "BZPOPMAX"
                | "BZMPOP"
                | "WAIT"
                | "WAITAOF"
        )
        || matches!(op, "XREAD" | "XREADGROUP")
            && args.iter().any(|s| s.eq_ignore_ascii_case("BLOCK"))
    {
        return Err("命令台支持一次执行一条会返回结果的命令。".into());
    }
    if read_only
        && !matches!(
            op,
            "PING"
                | "INFO"
                | "DBSIZE"
                | "GET"
                | "MGET"
                | "GETRANGE"
                | "STRLEN"
                | "TYPE"
                | "TTL"
                | "PTTL"
                | "EXISTS"
                | "SCAN"
                | "HGET"
                | "HMGET"
                | "HGETALL"
                | "HLEN"
                | "HEXISTS"
                | "HSCAN"
                | "LRANGE"
                | "LLEN"
                | "LINDEX"
                | "SMEMBERS"
                | "SCARD"
                | "SISMEMBER"
                | "SSCAN"
                | "ZRANGE"
                | "ZCARD"
                | "ZSCORE"
                | "ZCOUNT"
                | "ZSCAN"
                | "XRANGE"
                | "XREVRANGE"
                | "XLEN"
        )
    {
        return Err("只读模式下无法执行该命令。".into());
    }
    let result = reply(
        pool.console(
            args.get(1).copied().unwrap_or_default(),
            cmd(op).arg(&args[1..]),
        )
        .await?,
    );
    if result.to_string().len() > 1024 * 1024 {
        return Err("命令结果超过 1 MiB，请缩小范围。".into());
    }
    Ok(json!({"result":result}))
}
fn ttl(input: &Value) -> Result<i64> {
    input["ttl"]
        .as_i64()
        .filter(|n| (-1..=2147483647).contains(n))
        .ok_or_else(|| "TTL 应为 -1 至 2147483647 秒。".into())
}
async fn change(pool: &mut Pool, k: &str, seconds: Option<i64>) -> Result<i64> {
    match seconds {
        None => pool.query(k, cmd("DEL").arg(k)).await,
        Some(-1) => pool.query(k, cmd("PERSIST").arg(k)).await,
        Some(s) => pool.query(k, cmd("EXPIRE").arg(k).arg(s)).await,
    }
}
fn keys(input: &Value) -> Result<Vec<&str>> {
    let mut found = std::collections::HashSet::new();
    input["keys"]
        .as_array()
        .filter(|v| (1..=500).contains(&v.len()))
        .ok_or("请选择 1 至 500 个键。")?
        .iter()
        .map(key)
        .filter(|v| match v {
            Ok(k) => found.insert(*k),
            Err(_) => true,
        })
        .collect()
}

impl Redis {
    pub async fn connect(cfg: &Value) -> Result<Self> {
        validate(cfg)?;
        Ok(Self(Mutex::new(Database {
            pool: Pool::connect(cfg).await?,
            search: Search::default(),
        })))
    }
    pub async fn run(&self, action: &str, input: &Value, read_only: bool) -> Result<Value> {
        if read_only
            && matches!(
                action,
                "save" | "member" | "rename" | "delete" | "ttl" | "batchDelete" | "batchTtl"
            )
        {
            return Err("当前连接处于只读模式。".into());
        }
        let mut state = self.0.lock().await;
        let Database { pool, search } = &mut *state;
        let db = database(&pool.cfg)?;
        if input
            .get("expectedDatabase")
            .is_some_and(|n| n.as_i64() != Some(db))
        {
            return Err("当前数据库已切换，请刷新。".into());
        }
        match action {
            "scan" => search.page(pool, input).await,
            "get" => editor::get(pool, input).await,
            "save" => editor::save(pool, input).await,
            "member" => editor::member(pool, input).await,
            "rename" => {
                let old = key(&input["key"])?;
                let new = key(&input["newKey"])?;
                if new == old {
                    return Err("新键名与旧键名相同。".into());
                }
                if !pool
                    .query::<bool>(old, cmd("RENAMENX").arg(old).arg(new))
                    .await?
                {
                    return Err("目标键已存在，未覆盖。".into());
                }
                Ok(json!({"ok":true}))
            }
            "delete" | "ttl" => {
                change(
                    pool,
                    key(&input["key"])?,
                    if action == "ttl" {
                        Some(ttl(input)?)
                    } else {
                        None
                    },
                )
                .await?;
                Ok(json!({"ok":true}))
            }
            "batchDelete" | "batchTtl" => {
                let expiry = if action == "batchTtl" {
                    Some(ttl(input)?)
                } else {
                    None
                };
                let mut changed = 0;
                let mut failed = vec![];
                let selected = keys(input)?;
                for k in &selected {
                    match change(pool, k, expiry).await {
                        Ok(n) => changed += n,
                        Err(e) => failed.push(json!({"key":k,"reason":e})),
                    }
                }
                Ok(json!({"total":selected.len(),"changed":changed,"failed":failed}))
            }
            "command" => command(pool, input, read_only).await,
            "database" => Ok(json!({"database":db,"cluster":pool.clustered()})),
            "select" => {
                let next = input["database"]
                    .as_u64()
                    .filter(|n| *n <= 999999)
                    .ok_or("请输入有效的数据库编号。")?;
                let mut cfg = pool.cfg.clone();
                cfg["database"] = json!(next.to_string());
                validate(&cfg)?;
                *pool = Pool::connect(&cfg).await?;
                *search = Search::default();
                Ok(json!({"database":next,"cluster":pool.clustered()}))
            }
            "status" => metrics::status(pool).await,
            "slowlog" => metrics::slowlog(pool).await,
            "memory" => metrics::memory(pool, keys(input)?).await,
            _ => Err("未知 Redis 操作。".into()),
        }
    }
}
