use super::{
    connection::{Node, Pool},
    Result, Value,
};
use redis::cmd;
use serde_json::json;
use std::collections::{HashSet, VecDeque};
use uuid::Uuid;

#[derive(Default)]
pub(super) struct Search {
    pattern: String,
    token: String,
    nodes: VecDeque<Node>,
    cursor: u64,
    seen: HashSet<String>,
    queue: VecDeque<String>,
    bytes: usize,
    truncated: bool,
}
impl Search {
    pub async fn page(&mut self, pool: &mut Pool, input: &Value) -> Result<Value> {
        let pattern = input["pattern"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("*");
        if pattern.len() > 4096 {
            return Err("搜索模式过长。".into());
        }
        let token = input["cursor"].as_str().unwrap_or_default();
        if token.is_empty() {
            *self = Search {
                pattern: pattern.into(),
                nodes: pool.primaries().await?.into(),
                ..Default::default()
            };
        } else if self.token != token || pattern != self.pattern {
            return Err("本次扫描已失效，请重新搜索。".into());
        }
        for _ in 0..8 {
            let Some(node) = self.nodes.front() else {
                break;
            };
            if self.queue.len() >= 100 {
                break;
            }
            let (cursor, keys): (u64, Vec<Vec<u8>>) = pool
                .at(
                    node,
                    cmd("SCAN")
                        .arg(self.cursor)
                        .arg("MATCH")
                        .arg(pattern)
                        .arg("COUNT")
                        .arg(200),
                )
                .await?;
            self.cursor = cursor;
            if cursor == 0 {
                self.nodes.pop_front();
            }
            for bytes in keys {
                if bytes.len() > 4096 {
                    continue;
                }
                let Ok(key) = String::from_utf8(bytes) else {
                    continue;
                };
                if self.seen.insert(key.clone()) {
                    self.bytes += key.len();
                    self.queue.push_back(key);
                    if self.seen.len() >= 100_000 || self.bytes >= 16 * 1024 * 1024 {
                        self.truncated = true;
                        self.nodes.clear();
                        break;
                    }
                }
            }
        }
        let keys: Vec<_> = self.queue.drain(..100.min(self.queue.len())).collect();
        let more = !self.queue.is_empty() || !self.nodes.is_empty();
        self.token = if more {
            Uuid::new_v4().to_string()
        } else {
            String::new()
        };
        let page =
            json!({"keys":keys,"cursor":more.then_some(&self.token),"truncated":self.truncated});
        if !more {
            *self = Self::default()
        }
        Ok(page)
    }
}
