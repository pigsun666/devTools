use super::{
    connection::{stage, Pool},
    key, Result, Value,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use redis::cmd;
use serde_json::json;
use std::collections::HashSet;
use uuid::Uuid;

const MEMBER: usize = 65536;
const MAX: usize = 1024 * 1024;
const LIMIT: usize = 200;
fn text(v: &Value) -> Result<&str> {
    v.as_str()
        .filter(|s| s.len() <= MEMBER)
        .ok_or_else(|| "成员必须是 64 KiB 以内的文本。".into())
}
fn score(v: &Value) -> Result<String> {
    let s = if v.is_number() {
        v.to_string()
    } else {
        text(v)?.to_string()
    };
    if !matches!(s.as_str(), "inf" | "+inf" | "-inf") && !s.parse::<f64>().is_ok_and(f64::is_finite)
    {
        return Err("请输入有效的分数。".into());
    }
    Ok(s)
}
fn mutation_error(e: String) -> String {
    for (code, message) in [
        ("KEY_EXISTS", "键已存在，请换一个名称。"),
        ("KEY_MISSING", "键已删除或过期，请刷新后重试。"),
        ("TYPE_CHANGED", "键类型已变更或键已过期，请刷新后重试。"),
        ("VALUE_TOO_LARGE", "值已超出编辑器大小限制。"),
        ("MEMBER_CHANGED", "成员已变化或新成员已存在，请刷新后重试。"),
    ] {
        if e.contains(&format!("DEVTOOLS_{code}")) {
            return message.into();
        }
    }
    e
}
fn render(bytes: &[u8], editable: &mut bool) -> String {
    if bytes.len() <= MEMBER {
        if let Ok(s) = std::str::from_utf8(bytes) {
            return s.to_owned();
        }
    }
    *editable = false;
    format!(
        "[Base64] {}",
        STANDARD.encode(&bytes[..bytes.len().min(4096)])
    )
}

pub(super) async fn save(pool: &mut Pool, input: &Value) -> Result<Value> {
    let k = key(&input["key"])?;
    let kind = text(&input["type"])?;
    let value = &input["value"];
    let mut args = vec![];
    if kind == "string" {
        args.push(text(value)?.to_owned());
    } else {
        let items = value
            .as_array()
            .filter(|a| (1..=LIMIT).contains(&a.len()))
            .ok_or("集合应为包含 1 至 200 个成员的数组。")?;
        for item in items {
            match kind {
                "set" | "list" => args.push(text(item)?.to_owned()),
                "hash" | "zset" => {
                    let pair = item
                        .as_array()
                        .filter(|a| a.len() == 2)
                        .ok_or("每个成员应为一对值。")?;
                    let id = text(&pair[0])?.to_owned();
                    if kind == "hash" {
                        args.extend([id, text(&pair[1])?.to_owned()])
                    } else {
                        args.extend([score(&pair[1])?, id])
                    }
                }
                _ => return Err("不支持编辑此类型。".into()),
            }
        }
    }
    if args.iter().map(String::len).sum::<usize>() > MAX {
        return Err("编辑内容不能超过 1 MiB。".into());
    }
    let mut c = cmd("EVAL");
    c.arg(include_str!("save.lua"))
        .arg(if kind == "string" { 1 } else { 2 })
        .arg(k);
    if kind != "string" {
        c.arg(stage(k, pool.clustered()));
    }
    let mode = match input.get("create") {
        None => "",
        Some(Value::Bool(true)) => "1",
        Some(Value::Bool(false)) => "0",
        _ => return Err("无效的保存方式。".into()),
    };
    c.arg(kind).arg(mode).arg(args);
    pool.query::<()>(k, &c).await.map_err(mutation_error)?;
    Ok(json!({"ok":true}))
}

pub(super) async fn member(pool: &mut Pool, input: &Value) -> Result<Value> {
    let k = key(&input["key"])?;
    let kind = text(&input["type"])?;
    let op = text(&input["op"])?;
    if !matches!(kind, "set" | "hash" | "list" | "zset") || !matches!(op, "edit" | "add" | "remove")
    {
        return Err("无效的成员操作。".into());
    }
    let id = if op == "add" && matches!(kind, "list" | "set") {
        ""
    } else {
        text(&input["id"])?
    };
    if kind == "list" && op != "add" && id.parse::<usize>().is_err() {
        return Err("无效的列表下标。".into());
    }
    let old = if op == "add" || kind == "set" {
        ""
    } else {
        text(&input["old"])?
    };
    let value = if op == "remove" {
        String::new()
    } else if kind == "zset" {
        score(&input["value"])?
    } else {
        text(&input["value"])?.to_owned()
    };
    pool.query::<()>(
        k,
        cmd("EVAL")
            .arg(include_str!("member.lua"))
            .arg(1)
            .arg(k)
            .arg(kind)
            .arg(op)
            .arg(id)
            .arg(old)
            .arg(value)
            .arg(Uuid::new_v4().to_string()),
    )
    .await
    .map_err(mutation_error)?;
    Ok(json!({"ok":true}))
}

pub(super) async fn get(pool: &mut Pool, input: &Value) -> Result<Value> {
    let k = key(&input["key"])?;
    let kind: String = pool.query(k, cmd("TYPE").arg(k)).await?;
    let ttl: i64 = pool.query(k, cmd("TTL").arg(k)).await?;
    let mut editable = true;
    let mut out =
        json!({"key":k,"type":kind,"ttl":ttl,"value":null,"editable":false,"truncated":false});
    if ttl == -2 || kind == "none" {
        out["type"] = json!("none");
        return Ok(out);
    }
    let mut truncated = false;
    let value = match kind.as_str() {
        "string" => {
            let bytes: Vec<u8> = pool
                .query(k, cmd("GETRANGE").arg(k).arg(0).arg(MEMBER))
                .await?;
            truncated = bytes.len() > MEMBER;
            json!(render(&bytes[..bytes.len().min(MEMBER)], &mut editable))
        }
        "hash" | "set" | "list" | "zset" => {
            let (len_cmd, page_cmd, pair) = match kind.as_str() {
                "hash" => ("HLEN", "HSCAN", true),
                "set" => ("SCARD", "SSCAN", false),
                "list" => ("LLEN", "LRANGE", false),
                _ => ("ZCARD", "ZRANGE", true),
            };
            let total: usize = pool.query(k, cmd(len_cmd).arg(k)).await?;
            let start = input["cursor"].as_str().unwrap_or("0");
            let (n, skip) = start.split_once(':').unwrap_or((start, "0"));
            let mut cursor = n.parse::<u64>().map_err(|_| "无效的成员游标。")?;
            let mut skip = skip.parse::<usize>().map_err(|_| "无效的页内偏移。")?;
            let mut next_page = None;
            let begin = cursor;
            let mut rows = vec![];
            let mut seen = HashSet::new();
            let mut size = 0;
            let scanned = matches!(kind.as_str(), "hash" | "set");
            'page: for _ in 0..24 {
                let scan_cursor = cursor;
                let mut c = cmd(page_cmd);
                c.arg(k).arg(cursor);
                let bytes: Vec<Vec<u8>> = if scanned {
                    let (next, values): (u64, Vec<Vec<u8>>) =
                        pool.query(k, c.arg("COUNT").arg(50)).await?;
                    cursor = next;
                    values
                } else {
                    c.arg(
                        cursor
                            .checked_add(LIMIT as u64 - 1)
                            .ok_or("无效的成员游标。")?,
                    );
                    if pair {
                        c.arg("WITHSCORES");
                    }
                    let values = pool.query(k, &c).await?;
                    cursor = cursor.saturating_add(LIMIT as u64);
                    if cursor >= total as u64 {
                        cursor = 0
                    }
                    values
                };
                for (index, parts) in bytes
                    .chunks(if pair { 2 } else { 1 })
                    .enumerate()
                    .skip(skip)
                {
                    if scanned && !seen.insert(parts[0].clone()) {
                        continue;
                    }
                    size += parts.iter().map(|v| v.len().min(MEMBER)).sum::<usize>();
                    if size > MAX || rows.len() >= LIMIT {
                        // Dense encodings may ignore COUNT. Repeat the same SCAN with
                        // a local skip to drain the rest instead of losing members.
                        truncated = true;
                        if scanned {
                            next_page = Some(format!("{scan_cursor}:{index}"));
                        } else {
                            cursor = begin + rows.len() as u64;
                        }
                        break 'page;
                    }
                    let first = render(&parts[0], &mut editable);
                    if pair {
                        rows.push(json!([
                            first,
                            render(parts.get(1).ok_or("成员值缺失。")?, &mut editable)
                        ]))
                    } else {
                        rows.push(json!(first))
                    }
                }
                skip = 0;
                if !scanned || cursor == 0 || rows.len() >= LIMIT {
                    break;
                }
            }
            truncated |= rows.len() != total || begin != 0 || cursor != 0;
            out["total"] = json!(total);
            out["start"] = json!(start);
            out["cursor"] = json!(next_page.or_else(|| (cursor != 0).then(|| cursor.to_string())));
            out["membersEditable"] = json!(editable);
            Value::Array(rows)
        }
        _ => {
            editable = false;
            json!(format!("此类型（{kind}）可在命令台读取。"))
        }
    };
    out["value"] = value;
    out["editable"] = json!(editable && !truncated);
    out["truncated"] = json!(truncated);
    Ok(out)
}
