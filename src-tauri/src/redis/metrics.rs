use super::{reply, Pool, Result, Value};
use redis::cmd;
use serde_json::json;

pub(super) async fn status(pool: &mut Pool) -> Result<Value> {
    let mut result = vec![];
    for node in pool.primaries().await? {
        let info: String = pool.at(&node, &cmd("INFO")).await?;
        let mut data = json!({});
        for line in info.lines() {
            if let Some((name, v)) = line.split_once(':') {
                if name.starts_with("db")
                    || matches!(
                        name,
                        "redis_version"
                            | "role"
                            | "uptime_in_seconds"
                            | "connected_clients"
                            | "blocked_clients"
                            | "instantaneous_ops_per_sec"
                            | "used_memory"
                            | "used_memory_peak"
                            | "maxmemory"
                            | "used_memory_rss"
                            | "mem_fragmentation_ratio"
                            | "keyspace_hits"
                            | "keyspace_misses"
                            | "evicted_keys"
                            | "expired_keys"
                            | "total_commands_processed"
                    )
                {
                    data[name] = json!(v)
                }
            }
        }
        data["node"] = json!(node.label());
        result.push(data)
    }
    Ok(json!(result))
}

pub(super) async fn slowlog(pool: &mut Pool) -> Result<Value> {
    let mut rows = vec![];
    for node in pool.primaries().await? {
        let entries: Vec<redis::Value> = pool.at(&node, cmd("SLOWLOG").arg("GET").arg(50)).await?;
        for entry in entries {
            let entry = reply(entry);
            let Some(args) = entry[3].as_array() else {
                continue;
            };
            // Show the command and its arity, never values or authentication arguments.
            rows.push(json!({"node":node.label(),"id":entry[0],"timestamp":entry[1],"micros":entry[2],"command":args.first(),"argc":args.len().saturating_sub(1),"client":entry[4]}))
        }
    }
    rows.sort_by_key(|v| std::cmp::Reverse(v["timestamp"].as_u64()));
    Ok(json!(rows))
}

pub(super) async fn memory(pool: &mut Pool, keys: Vec<&str>) -> Result<Value> {
    let mut rows = vec![];
    for k in keys {
        let size: Option<u64> = pool
            .query(k, cmd("MEMORY").arg("USAGE").arg(k).arg("SAMPLES").arg(5))
            .await?;
        if let Some(bytes) = size {
            rows.push(json!({"key":k,"bytes":bytes}));
        }
    }
    rows.sort_by_key(|v| std::cmp::Reverse(v["bytes"].as_u64()));
    Ok(json!(rows))
}
