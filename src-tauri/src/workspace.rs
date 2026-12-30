//! The prototype has no access to the Electron vault. Drop all connections and
//! saved queries with the process, even if the page never sends a close event.
use crate::pg::{self, Result};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{Emitter, WebviewWindow};
use tokio::sync::{oneshot, Mutex as AsyncMutex};
use tokio_postgres::{Client, NoTls};
use uuid::Uuid;

#[derive(Default)]
pub struct Workspace(Mutex<Registry>);

#[derive(Default)]
struct Registry {
    profiles: BTreeMap<String, Value>,
    queries: BTreeMap<String, Value>,
    sessions: HashMap<String, Arc<Session>>,
    pending: HashMap<String, Pending>,
}
struct Session {
    connection: String,
    database: String,
    client: Client,
    serial: AsyncMutex<()>,
    tree: bool,
}
struct Pending {
    connection: String,
    database: Option<String>,
    session: Option<String>,
    // Dropping the sender on cancel/disconnect wakes the selected receiver.
    _cancel: oneshot::Sender<()>,
}

fn id() -> String {
    Uuid::new_v4().to_string()
}
fn millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn text(value: &Value) -> Result<&str> {
    value
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "缺少参数。".into())
}
fn summary(config: &Value) -> Value {
    const KEYS: &[&str] = &[
        "id",
        "name",
        "tool",
        "group",
        "environment",
        "host",
        "port",
        "lastUsed",
        "visibleDatabases",
        "autoOpenDatabases",
    ];
    Value::Object(
        KEYS.iter()
            .filter_map(|&k| config.get(k).map(|v| (k.to_string(), v.clone())))
            .collect(),
    )
}

impl Registry {
    fn notify(&self, window: &WebviewWindow) {
        let items: Vec<_> = self
            .sessions
            .values()
            .filter(|s| !s.client.is_closed())
            .map(|s| json!({"connectionId":s.connection,"database":s.database}))
            .collect();
        let _ = window.emit("postgresSessionsChanged", items);
    }
    fn disconnect(&mut self, connection: &str, database: Option<&str>) {
        self.sessions
            .retain(|_, s| s.connection != connection || database.is_some_and(|d| d != s.database));
        self.pending.retain(|_, r| {
            r.connection != connection || (database.is_some() && database != r.database.as_deref())
        });
    }
    fn close(&mut self, key: &str) {
        self.sessions.remove(key);
        self.pending
            .retain(|_, r| r.session.as_deref() != Some(key));
    }
    fn config(&self, key: &str) -> Result<&Value> {
        self.profiles
            .get(key)
            .ok_or_else(|| "原型连接已失效，请重新创建。".into())
    }
    fn save(&mut self, mut cfg: Value) -> Result<Value> {
        pg::validate_profile(&cfg)?;
        if text(&cfg["name"])?.trim().is_empty() {
            return Err("请输入连接名称。".into());
        }
        let key = match cfg["id"].as_str().filter(|s| !s.is_empty()) {
            Some(k) => {
                self.config(k)?;
                self.disconnect(k, None);
                k.to_string()
            }
            None => id(),
        };
        cfg["id"] = json!(key);
        let public = summary(&cfg);
        self.profiles.insert(key, cfg);
        Ok(public)
    }
    fn save_query(&mut self, mut value: Value) -> Result<Value> {
        self.config(text(&value["connectionId"])?)?;
        text(&value["database"])?;
        text(&value["name"])?;
        if value["sql"]
            .as_str()
            .is_none_or(|s| s.len() > 4 * 1024 * 1024)
        {
            return Err("请提供不超过 4 MiB 的 SQL。".into());
        }
        let key = if let Some(k) = value["id"].as_str() {
            let old = self.queries.get(k).ok_or("找不到已保存的查询。")?;
            if old["connectionId"] != value["connectionId"] || old["database"] != value["database"]
            {
                return Err("查询归属不一致。".into());
            }
            k.to_owned()
        } else {
            id()
        };
        value["id"] = json!(key);
        value["updatedAt"] = json!(millis());
        self.queries.insert(key, value.clone());
        Ok(value)
    }
}

impl Workspace {
    fn registry(&self) -> std::sync::MutexGuard<'_, Registry> {
        self.0.lock().expect("workspace lock")
    }
    pub async fn dispatch(
        &self,
        window: &WebviewWindow,
        method: &str,
        args: &[Value],
    ) -> Result<Value> {
        let arg = |i: usize| args.get(i).unwrap_or(&Value::Null);
        let string = |i| text(arg(i));
        // No std mutex is held across a network operation.
        match method {
            "setTitleBarTheme" => return Ok(Value::Null),
            "writeClipboard" => return clipboard(arg(0).as_str().ok_or("无法复制。")?),
            "list" => {
                return Ok(Value::Array(
                    self.registry().profiles.values().map(summary).collect(),
                ))
            }
            "get" => return self.registry().config(string(0)?).cloned(),
            "save" => {
                let mut reg = self.registry();
                let public = reg.save(arg(0).clone())?;
                reg.notify(window);
                return Ok(public);
            }
            "remove" | "disconnectPostgresDatabase" | "disconnectPostgresConnection" => {
                let key = string(0)?;
                let mut reg = self.registry();
                reg.disconnect(
                    key,
                    if method == "disconnectPostgresDatabase" {
                        Some(string(1)?)
                    } else {
                        None
                    },
                );
                if method == "remove" {
                    reg.profiles.remove(key);
                    reg.queries.retain(|_, q| q["connectionId"] != key);
                }
                reg.notify(window);
                return Ok(Value::Null);
            }
            "listQueries" => {
                return Ok(Value::Array(
                    self.registry()
                        .queries
                        .values()
                        .filter(|q| q["connectionId"] == *arg(0) && q["database"] == *arg(1))
                        .cloned()
                        .collect(),
                ))
            }
            "saveQuery" => return self.registry().save_query(arg(0).clone()),
            "deleteQuery" => {
                self.registry().queries.remove(string(0)?);
                return Ok(Value::Null);
            }
            "cancel" => {
                self.registry().pending.remove(string(0)?);
                return Ok(Value::Null);
            }
            "close" => {
                let mut reg = self.registry();
                reg.close(string(0)?);
                reg.notify(window);
                return Ok(Value::Null);
            }
            "run" => {
                return self
                    .execute(window, string(0)?, string(1)?, arg(2), string(3)?)
                    .await
            }
            _ => {}
        }

        let (key, db, request) = match method {
            "test" => ("", None, string(1)?),
            "listPostgresDatabases" => (string(0)?, None, string(1)?),
            "postgresCatalog" => (string(0)?, Some(string(1)?), string(4)?),
            "connectPostgresDatabase" => (string(0)?, Some(string(1)?), string(2)?),
            "open" => (string(0)?, arg(2).as_str(), string(1)?),
            _ => return Err("当前原型仅支持本机 PostgreSQL 只读查询。".into()),
        };
        let (cfg, cancelled) = {
            let mut reg = self.registry();
            let cfg = if method == "test" {
                arg(0).clone()
            } else {
                reg.config(key)?.clone()
            };
            let rx = reg.track(request, key, db, None)?;
            (cfg, rx)
        };
        let operation = async {
            let client = pg::connect(&cfg, db).await?;
            match method {
                "test" => Ok((json!({"connected":true}), None)),
                "listPostgresDatabases" => Ok((pg::databases(&client).await?, None)),
                "postgresCatalog" => Ok((pg::run(&client, string(2)?, arg(3)).await?, None)),
                "connectPostgresDatabase" => {
                    Ok((pg::run(&client, "schemas", &json!({})).await?, Some(client)))
                }
                _ => {
                    if let Some(schema) = arg(3).as_str() {
                        pg::set_schema(&client, schema).await?;
                    }
                    Ok((Value::Null, Some(client)))
                }
            }
        };
        let result: Result<_> = tokio::select! {
            biased;
            _=cancelled=>return Err("操作已取消。".into()),
            res=operation=>res,
        };
        let mut reg = self.registry();
        if reg.pending.remove(request).is_none() {
            return Err("连接已关闭。".into());
        }
        let (value, client) = result?;
        if let Some(client) = client {
            let database = db
                .or_else(|| cfg["database"].as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("postgres")
                .to_owned();
            let tree = method == "connectPostgresDatabase";
            if tree {
                reg.sessions
                    .retain(|_, s| !(s.tree && s.connection == key && s.database == database));
            }
            let session_id = id();
            reg.sessions.insert(
                session_id.clone(),
                Arc::new(Session {
                    connection: key.to_owned(),
                    database,
                    tree,
                    client,
                    serial: AsyncMutex::new(()),
                }),
            );
            if let Some(profile) = reg.profiles.get_mut(key) {
                profile["lastUsed"] = json!(millis());
            }
            reg.notify(window);
            if !tree {
                return Ok(json!({"id":session_id,"readOnly":true}));
            }
        }
        Ok(value)
    }

    async fn execute(
        &self,
        window: &WebviewWindow,
        key: &str,
        action: &str,
        input: &Value,
        request: &str,
    ) -> Result<Value> {
        let (session, mut cancelled) = {
            let mut reg = self.registry();
            let session = reg.sessions.get(key).cloned().ok_or("工作区已关闭。")?;
            let rx = reg.track(
                request,
                &session.connection,
                Some(&session.database),
                Some(key),
            )?;
            (session, rx)
        };
        let _guard = tokio::select! {
            biased;
            _=&mut cancelled=>return Err("操作已取消。".into()),
            lock=session.serial.lock()=>lock,
        };
        let client = &session.client;
        let task = pg::run(client, action, input);
        tokio::pin!(task);
        let mut discarded = false;
        let response = tokio::select! {
            res=&mut task=>res,
            _=cancelled=>{
                // Drain the read-only transaction before allowing another statement.
                let drain=async {let _=client.cancel_token().cancel_query(NoTls).await;let _=task.await;};
                discarded=tokio::time::timeout(Duration::from_secs(4),drain).await.is_err();
                Err("操作已取消。".into())
            }
        };
        let mut reg = self.registry();
        reg.pending.remove(request);
        if (discarded || client.is_closed()) && reg.sessions.contains_key(key) {
            reg.close(key);
            reg.notify(window);
            let _ = window.emit("postgresSessionLost", key);
        }
        response
    }
}

impl Registry {
    fn track(
        &mut self,
        key: &str,
        connection: &str,
        database: Option<&str>,
        session: Option<&str>,
    ) -> Result<oneshot::Receiver<()>> {
        if self.pending.contains_key(key) {
            return Err("请求 ID 已使用。".into());
        }
        let (cancel, rx) = oneshot::channel();
        self.pending.insert(
            key.into(),
            Pending {
                connection: connection.into(),
                database: database.map(str::to_owned),
                session: session.map(str::to_owned),
                _cancel: cancel,
            },
        );
        Ok(rx)
    }
}

#[cfg(target_os = "macos")]
fn clipboard(value: &str) -> Result<Value> {
    use std::{
        io::Write,
        process::{Command, Stdio},
    };
    if value.len() > 32 * 1024 * 1024 {
        return Err("请缩小复制范围。".into());
    }
    let mut child = Command::new("/usr/bin/pbcopy")
        .stdin(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let written = child
        .stdin
        .take()
        .ok_or("无法写入剪贴板。")?
        .write_all(value.as_bytes());
    let status = child.wait().map_err(|e| e.to_string())?;
    if written.is_err() || !status.success() {
        return Err("无法写入剪贴板。".into());
    }
    Ok(Value::Null)
}
#[cfg(not(target_os = "macos"))]
fn clipboard(_: &str) -> Result<Value> {
    Err("原型的剪贴板目前仅支持 Mac。".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn session_only_summary_and_disconnect() {
        let mut reg = Registry::default();
        let saved = reg
            .save(json!({
                "tool":"postgres", "host":"127.0.0.1", "port":56413, "username":"workbench",
                "database":"workbench_bench", "name":"sample", "password":"fixture",
                "tls":false, "ssh":false
            }))
            .unwrap();
        assert!(saved.get("password").is_none());
        let key = saved["id"].as_str().unwrap();
        let mut a = reg.track("a", key, Some("one"), None).unwrap();
        let mut b = reg.track("b", key, Some("two"), None).unwrap();
        reg.disconnect(key, Some("one"));
        assert_eq!(a.try_recv(), Err(oneshot::error::TryRecvError::Closed));
        assert_eq!(b.try_recv(), Err(oneshot::error::TryRecvError::Empty));
        assert!(reg
            .save_query(
                json!({"connectionId":key,"name":"example","database":"two","sql":"SELECT 1"})
            )
            .is_ok());
        assert!(Registry::default().profiles.is_empty());
    }
}
