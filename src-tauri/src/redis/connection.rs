use super::{Result, Value};
use crate::pg::transport::secure_stream;
use redis::{aio::MultiplexedConnection, cmd, Cmd, ErrorKind, FromRedisValue, RedisConnectionInfo};
use serde_json::json;
use std::{collections::HashMap, time::Duration};
use tokio::task::JoinHandle;
use uuid::Uuid;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) struct Node(String, u16);
struct Socket {
    conn: MultiplexedConnection,
    task: JoinHandle<()>,
}
impl Drop for Socket {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Socket {
    async fn open(cfg: &Value, node: &Node) -> Result<Self> {
        let mut target = cfg.clone();
        target["host"] = json!(node.0);
        target["port"] = json!(node.1);
        let auth = |name: &str| {
            cfg[name]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        };
        let info = RedisConnectionInfo {
            db: super::database(cfg)?,
            username: auth("username"),
            password: auth("password"),
            ..Default::default()
        };
        let (conn, task) = MultiplexedConnection::new_with_response_timeout(
            &info,
            secure_stream(&target).await?,
            Some(Duration::from_secs(8)),
        )
        .await
        .map_err(|e| e.to_string())?;
        Ok(Self {
            conn,
            task: tokio::spawn(task),
        })
    }
}

fn hash_tag(key: &str) -> &str {
    key.split_once('{')
        .and_then(|(_, tail)| tail.split_once('}'))
        .map(|(tag, _)| tag)
        .filter(|s| !s.is_empty())
        .unwrap_or(key)
}
fn slot(key: &str) -> u16 {
    crc16::State::<crc16::XMODEM>::calculate(hash_tag(key).as_bytes()) & 0x3fff
}
pub(super) fn stage(key: &str, cluster: bool) -> String {
    let id = Uuid::new_v4();
    if !cluster {
        return format!("__devtools_stage:{id}");
    }
    let tag = hash_tag(key);
    if !tag.is_empty() && !tag.contains('}') {
        return format!("__devtools_stage:{{{tag}}}:{id}");
    }
    let expected = slot(key);
    let matching = (0u32..)
        .map(|n| n.to_string())
        .find(|tag| slot(tag) == expected)
        .expect("all 16384 slots have a numeric tag");
    format!("__devtools_stage:{{{matching}}}:{id}")
}

pub(super) struct Pool {
    pub cfg: Value,
    pub seed: Node,
    sockets: HashMap<Node, Socket>,
    slots: Vec<(u16, u16, Node)>,
}
impl Pool {
    pub fn clustered(&self) -> bool {
        self.cfg["redisCluster"] == true
    }
    pub async fn connect(cfg: &Value) -> Result<Self> {
        let seed = Node(
            cfg["host"]
                .as_str()
                .ok_or("缺少 Redis 地址。")?
                .trim()
                .into(),
            cfg["port"].as_u64().ok_or("缺少 Redis 端口。")? as u16,
        );
        let mut p = Pool {
            cfg: cfg.clone(),
            seed,
            sockets: HashMap::new(),
            slots: vec![],
        };
        p.at::<String>(&p.seed.clone(), &cmd("PING")).await?;
        if p.clustered() {
            p.primaries().await?;
        }
        Ok(p)
    }
    pub async fn primaries(&mut self) -> Result<Vec<Node>> {
        if !self.clustered() {
            return Ok(vec![self.seed.clone()]);
        }
        let rows: Vec<Vec<redis::Value>> = self
            .at(&self.seed.clone(), cmd("CLUSTER").arg("SLOTS"))
            .await?;
        let mut nodes = vec![];
        let mut slots = vec![];
        for row in rows {
            let [a, b, redis::Value::Array(server), ..] = &row[..] else {
                return Err("无效的集群槽位。".into());
            };
            let [address, port, ..] = &server[..] else {
                return Err("无效的 Redis 节点。".into());
            };
            let host = Option::<String>::from_redis_value(address)
                .map_err(|e| e.to_string())?
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| self.seed.0.clone());
            let num = |v: &redis::Value| u16::from_redis_value(v).map_err(|e| e.to_string());
            let node = Node(host, num(port)?);
            if !nodes.contains(&node) {
                nodes.push(node.clone())
            }
            slots.push((num(a)?, num(b)?, node));
        }
        if nodes.is_empty() {
            return Err("Redis Cluster 没有可用的主节点。".into());
        }
        self.sockets
            .retain(|n, _| n == &self.seed || nodes.contains(n));
        self.slots = slots;
        Ok(nodes)
    }
    fn node(&self, key: &str) -> Node {
        let index = slot(key);
        self.slots
            .iter()
            .find(|(a, b, _)| (*a..=*b).contains(&index))
            .map(|(_, _, n)| n)
            .unwrap_or(&self.seed)
            .clone()
    }
    pub async fn query<T: FromRedisValue>(&mut self, key: &str, c: &Cmd) -> Result<T> {
        self.execute(self.node(key), c, false).await
    }
    pub async fn at<T: FromRedisValue>(&mut self, node: &Node, c: &Cmd) -> Result<T> {
        self.execute(node.clone(), c, false).await
    }
    pub async fn console(&mut self, key: &str, c: &Cmd) -> Result<redis::Value> {
        self.execute(self.node(key), c, true).await
    }
    async fn execute<T: FromRedisValue>(
        &mut self,
        mut node: Node,
        c: &Cmd,
        isolated: bool,
    ) -> Result<T> {
        let mut asking = false;
        for _ in 0..5 {
            // Keep isolated commands and ASKING out of the shared pool, even on cancellation.
            let mut fresh;
            let socket = if isolated || asking {
                fresh = Socket::open(&self.cfg, &node).await?;
                &mut fresh
            } else {
                if !self.sockets.contains_key(&node) {
                    self.sockets
                        .insert(node.clone(), Socket::open(&self.cfg, &node).await?);
                }
                self.sockets.get_mut(&node).unwrap()
            };
            if asking {
                cmd("ASKING")
                    .query_async::<()>(&mut socket.conn)
                    .await
                    .map_err(|e| e.to_string())?;
            }
            let e = match c.query_async::<T>(&mut socket.conn).await {
                Ok(t) => return Ok(t),
                Err(e) => e,
            };
            if self.clustered() {
                if let Some((addr, _)) = e.redirect_node() {
                    let (host, p) = addr.rsplit_once(':').ok_or("集群重定向地址无效。")?;
                    let host = if host.is_empty() {
                        node.0.clone()
                    } else {
                        host.trim_matches(['[', ']']).into()
                    };
                    node = Node(host, p.parse().map_err(|_| "集群重定向端口无效。")?);
                    asking = e.kind() == ErrorKind::Ask;
                    continue;
                }
            }
            // An I/O failure doesn't say whether a write ran. Never replay it.
            if e.is_io_error() {
                self.sockets.remove(&node);
            }
            return Err(e.to_string());
        }
        Err("集群重定向次数超限，请重新扫描。".into())
    }
}

impl Node {
    pub(super) fn label(&self) -> String {
        format!("{}:{}", self.0, self.1)
    }
}
