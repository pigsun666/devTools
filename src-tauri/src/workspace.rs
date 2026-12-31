mod transfer;

use crate::{
    files::{self, Files},
    pg::{self, Result},
    service::{self, Service},
    vault::{Store, Vault},
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{Emitter, WebviewWindow};
use tokio::sync::{oneshot, Mutex as AsyncMutex};
use tokio_postgres::Client;
use uuid::Uuid;

#[derive(Default)]
pub struct Workspace(Arc<Mutex<Registry>>);

#[derive(Default)]
struct Registry {
    data: Store,
    vault: Option<Vault>,
    migration: Option<transfer::Preview>,
    files: Files,
    sessions: HashMap<String, Arc<Session>>,
    pending: HashMap<String, Pending>,
}
struct Session {
    connection: String,
    database: String,
    backend: Backend,
    tree: bool,
}

enum Backend {
    Postgres {
        client: Client,
        serial: Box<AsyncMutex<pg::Scope>>,
    },
    Other(Box<Service>),
}
impl Session {
    fn pg_live(&self) -> bool {
        matches!(&self.backend, Backend::Postgres{client,..} if !client.is_closed())
    }
    fn ensure_pg(&self) -> Result<()> {
        if self.pg_live() {
            Ok(())
        } else {
            Err("请选择有效的 PostgreSQL 会话。".into())
        }
    }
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
            .filter(|s| s.pg_live())
            .map(|s| json!({"connectionId":s.connection,"database":s.database}))
            .collect();
        let _ = window.emit("postgresSessionsChanged", items);
    }
    fn disconnect(&mut self, connection: &str, database: Option<&str>) {
        self.sessions.retain(|key, s| {
            let keep = s.connection != connection || database.is_some_and(|d| d != s.database);
            if !keep {
                self.files.discard(key);
            }
            keep
        });
        self.pending.retain(|_, r| {
            r.connection != connection || (database.is_some() && database != r.database.as_deref())
        });
    }
    fn close(&mut self, key: &str) {
        self.files.discard(key);
        self.sessions.remove(key);
        self.pending
            .retain(|_, r| r.session.as_deref() != Some(key));
    }
    fn session(&self, key: &str) -> Result<Arc<Session>> {
        self.sessions
            .get(key)
            .cloned()
            .ok_or_else(|| "工作区已关闭。".into())
    }
    fn load(&mut self, window: &WebviewWindow) -> Result<()> {
        #[cfg(feature = "bench-hooks")]
        if std::env::var_os("DEVTOOLS_BENCH_FILE").is_some() {
            return Ok(());
        }
        if self.vault.is_none() {
            let (vault, data) = Vault::open(window)?;
            self.vault = Some(vault);
            self.data = data;
        }
        Ok(())
    }
    fn edit<T>(&mut self, change: impl FnOnce(&mut Store) -> Result<T>) -> Result<T> {
        let mut data = self.data.clone();
        let result = change(&mut data)?;
        if let Some(vault) = &mut self.vault {
            vault.write(&data)?;
        }
        self.data = data;
        Ok(result)
    }
}
impl Store {
    fn config(&self, key: &str) -> Result<&Value> {
        self.profiles
            .get(key)
            .ok_or_else(|| "连接已失效，请重新创建。".into())
    }
    fn save(&mut self, mut cfg: Value) -> Result<Value> {
        service::normalize(&mut cfg);
        service::validate(&cfg)?;
        for field in ["host", "name", "group", "sshHost", "servername"] {
            if let Some(value) = cfg[field].as_str() {
                cfg[field] = json!(value.trim());
            }
        }
        files::check_profile_fields(&cfg)?;
        if cfg["name"].as_str().is_none_or(str::is_empty) {
            return Err("请输入连接名称。".into());
        }
        let key = cfg["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let key = if let Some(key) = key {
            let old = self.config(&key)?;
            if let Some(last) = old.get("lastUsed") {
                cfg["lastUsed"] = last.clone();
            }
            key
        } else {
            id()
        };
        cfg["id"] = json!(key);
        let public = summary(&cfg);
        self.profiles.insert(key, cfg);
        Ok(public)
    }
    fn save_query(&mut self, mut value: Value) -> Result<Value> {
        self.config(text(&value["connectionId"])?)?;
        text(&value["database"])?;
        if text(&value["name"])?.trim().is_empty() || text(&value["name"])?.chars().count() > 160 {
            return Err("请输入不超过 160 个字符的查询名称。".into());
        }
        if value["sql"]
            .as_str()
            .is_none_or(|s| s.is_empty() || s.chars().count() > 500_000)
        {
            return Err("请提供不超过 500000 个字符的 SQL。".into());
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
        self.check_query_limits()?;
        Ok(value)
    }
    pub(crate) fn check_query_limits(&self) -> Result<()> {
        if self.queries.len() > 500
            || serde_json::to_vec(&self.queries)
                .map_err(|e| e.to_string())?
                .len()
                > 8 * 1024 * 1024
        {
            return Err("保存查询上限为 500 条，合计不得超过 8 MiB。".into());
        }
        Ok(())
    }
}

impl Workspace {
    pub fn ensure_can_exit(&self) -> Result<()> {
        let reg = self.registry();
        if !reg.pending.is_empty() {
            return Err("有数据库操作正在进行，请稍后重试。".into());
        }
        for session in reg.sessions.values() {
            if let Backend::Postgres { serial, .. } = &session.backend {
                if serial
                    .try_lock()
                    .map_err(|_| "数据库会话正忙，请稍后重试。")?
                    .in_transaction()
                {
                    return Err("请先提交或回滚所有 PostgreSQL 事务。".into());
                }
            }
        }
        Ok(())
    }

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
        if method == "setTitleBarTheme" {
            use tauri::{window::Color, Theme};
            let (theme, background) = match string(0)? {
                "dark" => (Theme::Dark, Color(15, 15, 16, 255)),
                "light" => (Theme::Light, Color(241, 242, 245, 255)),
                _ => return Err("无效的标题栏主题。".into()),
            };
            window
                .set_background_color(Some(background))
                .map_err(|e| e.to_string())?;
            window.set_theme(Some(theme)).map_err(|e| e.to_string())?;
            return Ok(Value::Null);
        }
        if method == "writeClipboard" {
            return clipboard(arg(0).as_str().ok_or("无法复制。")?);
        }
        self.registry().load(window)?;
        match method {
            "inspectMigration" => return self.inspect_migration(window, string(0)?).await,
            "discardMigration" => {
                self.registry().discard_migration(string(0)?);
                return Ok(Value::Null);
            }
            "list" => {
                let reg = self.registry();
                let mut items: Vec<_> = reg.data.profiles.values().map(summary).collect();
                items.sort_by(|a, b| {
                    b["lastUsed"]
                        .as_u64()
                        .cmp(&a["lastUsed"].as_u64())
                        .then_with(|| a["name"].as_str().cmp(&b["name"].as_str()))
                });
                return Ok(Value::Array(items));
            }
            "get" => return self.registry().data.config(string(0)?).cloned(),
            "save" => {
                let mut reg = self.registry();
                let saved = reg.edit(|s| s.save(arg(0).clone()))?;
                if let Some(k) = arg(0)["id"].as_str().filter(|s| !s.is_empty()) {
                    reg.disconnect(k, None);
                }
                reg.notify(window);
                return Ok(saved);
            }
            "importConnections" => {
                let configs = files::import_connections().await?;
                let entries = configs.as_array().ok_or("无效的连接文件。")?;
                if entries.is_empty() {
                    return Ok(configs);
                }
                return self.registry().edit(|s| {
                    entries
                        .iter()
                        .cloned()
                        .map(|v| s.save(v))
                        .collect::<Result<Vec<_>>>()
                        .map(Value::Array)
                });
            }
            "exportConnections" => {
                let profiles: Vec<_> = self.registry().data.profiles.values().cloned().collect();
                return files::export_connections(&profiles).await;
            }
            "remove" | "disconnectPostgresDatabase" | "disconnectPostgresConnection" => {
                let key = string(0)?;
                let mut reg = self.registry();
                if method == "remove" {
                    reg.edit(|s| {
                        s.profiles.remove(key);
                        s.queries.retain(|_, q| q["connectionId"] != key);
                        Ok(())
                    })?;
                }
                reg.disconnect(
                    key,
                    if method == "disconnectPostgresDatabase" {
                        Some(string(1)?)
                    } else {
                        None
                    },
                );
                reg.notify(window);
                return Ok(Value::Null);
            }
            "listQueries" => {
                let mut items: Vec<_> = self
                    .registry()
                    .data
                    .queries
                    .values()
                    .filter(|q| q["connectionId"] == *arg(0) && q["database"] == *arg(1))
                    .cloned()
                    .collect();
                items.sort_by_key(|q| std::cmp::Reverse(q["updatedAt"].as_u64()));
                return Ok(Value::Array(items));
            }
            "saveQuery" => return self.registry().edit(|s| s.save_query(arg(0).clone())),
            "deleteQuery" => {
                return self.registry().edit(|s| {
                    s.queries.remove(string(0)?);
                    Ok(Value::Null)
                })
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
            "setWritable" => {
                let session = self.registry().session(string(0)?)?;
                let read_only = !arg(1).as_bool().ok_or("无效的写入模式。")?;
                match &session.backend {
                    Backend::Postgres { serial, .. } => serial.lock().await.read_only = read_only,
                    Backend::Other(s) => s.set_read_only(read_only).await,
                }
                return Ok(Value::Null);
            }
            "run" => {
                return self
                    .execute(window, string(0)?, string(1)?, arg(2), string(3)?)
                    .await
            }
            "readCsv" => return files::read_csv(arg(0).as_str().unwrap_or("utf-8")).await,
            "exportCsv" => return files::export_csv(arg(0), arg(1)).await,
            "chooseTableExport" => {
                let key = string(0)?;
                let files = {
                    let reg = self.registry();
                    reg.session(key)?.ensure_pg()?;
                    reg.files.clone()
                };
                let choice = files.choose(key, string(1)?).await?;
                if !self.registry().sessions.contains_key(key) {
                    files.discard(key);
                    return Err("工作区已关闭。".into());
                }
                return Ok(choice);
            }
            "exportTableCsv" => {
                let key = string(0)?;
                let request = string(4)?;
                let (session, cfg, csv, cancelled) = {
                    let mut reg = self.registry();
                    let s = reg.session(key)?;
                    s.ensure_pg()?;
                    let cfg = reg.data.config(&s.connection)?.clone();
                    let csv = reg.files.take(key, string(1)?)?;
                    let rx = reg.track(request, &s.connection, Some(&s.database), Some(key))?;
                    (s, cfg, csv, rx)
                };
                let export =
                    pg::export::table(&cfg, &session.database, arg(2), arg(3), csv, |rows| {
                        let _ = window.emit(
                            "tableExportProgress",
                            json!({"requestId":request,"rows":rows}),
                        );
                    });
                let result = tokio::select! {
                    biased;
                    _=cancelled=>return Err("操作已取消。".into()),
                    result=export=>result,
                };
                self.registry().pending.remove(request);
                return result.map_err(|e| pg::public_error(&cfg, e));
            }
            _ => {}
        }
        let (key, db, request) = match method {
            "test" => ("", None, string(1)?),
            "listPostgresDatabases" => (string(0)?, None, string(1)?),
            "postgresCatalog" => (string(0)?, Some(string(1)?), string(4)?),
            "connectPostgresDatabase" => (string(0)?, Some(string(1)?), string(2)?),
            "open" => (string(0)?, arg(2).as_str(), string(1)?),
            _ => return Err("不支持的工作区操作。".into()),
        };
        if method == "connectPostgresDatabase" {
            let tree = self
                .registry()
                .sessions
                .iter()
                .find(|(_, s)| {
                    s.tree && s.connection == key && Some(s.database.as_str()) == db && s.pg_live()
                })
                .map(|(id, _)| id.clone());
            if let Some(tree) = tree {
                return self
                    .execute(window, &tree, "schemas", &Value::Null, request)
                    .await;
            }
        }
        let (cfg, cancelled) = {
            let mut reg = self.registry();
            let cfg = if method == "test" {
                arg(0).clone()
            } else {
                reg.data.config(key)?.clone()
            };
            let rx = reg.track(request, key, db, None)?;
            (cfg, rx)
        };
        let schema = if method == "open" {
            arg(3).as_str().filter(|s| !s.is_empty())
        } else {
            None
        };
        let read_only = cfg["environment"] == "production";
        let operation = async {
            if cfg["tool"] != "postgres" {
                if !matches!(method, "test" | "open") || db.is_some() || schema.is_some() {
                    return Err("该操作仅支持 PostgreSQL。".into());
                }
                let service = Service::connect(&cfg).await?;
                return if method == "test" {
                    Ok((json!({"connected":true}), None))
                } else {
                    Ok((Value::Null, Some(Backend::Other(Box::new(service)))))
                };
            }
            let client = pg::connect(&cfg, db).await?;
            let backend = |client| Backend::Postgres {
                client,
                serial: Box::new(AsyncMutex::new(pg::Scope::new(read_only, schema))),
            };
            match method {
                "test" => {
                    client
                        .batch_execute("SELECT 1")
                        .await
                        .map_err(pg::db_error)?;
                    Ok((json!({"connected":true}), None))
                }
                "listPostgresDatabases" => Ok((pg::databases(&client).await?, None)),
                "postgresCatalog" => {
                    let action = string(2)?;
                    if !matches!(
                        action,
                        "schemas" | "objects" | "details" | "completion" | "completionColumns"
                    ) {
                        return Err("不支持的目录请求。".into());
                    }
                    Ok((pg::run(&client, action, arg(3)).await?, None))
                }
                "connectPostgresDatabase" => Ok((
                    pg::run(&client, "schemas", &json!({})).await?,
                    Some(backend(client)),
                )),
                _ => {
                    if let Some(schema) = schema {
                        pg::set_schema(&client, schema).await?;
                    }
                    Ok((Value::Null, Some(backend(client))))
                }
            }
        };
        let result: Result<_> = tokio::select! {
            biased;
            _=cancelled=>return Err("操作已取消。".into()),
            res=tokio::time::timeout(service::budget(&cfg,if cfg["tool"]=="postgres"{30}else if method=="test"{16}else{20}),operation)=>res.unwrap_or_else(|_|Err("连接或读取目录超时。".into())),
        };
        let mut reg = self.registry();
        if reg.pending.remove(request).is_none() {
            return Err("连接已关闭。".into());
        }
        let (value, backend) = result.map_err(|e| pg::public_error(&cfg, e))?;
        if backend.is_some() || method == "listPostgresDatabases" {
            reg.edit(|s| {
                if let Some(profile) = s.profiles.get_mut(key) {
                    profile["lastUsed"] = json!(millis());
                }
                Ok(())
            })?;
        }
        if let Some(backend) = backend {
            let database = db
                .or_else(|| cfg["database"].as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("postgres")
                .to_owned();
            let tree = method == "connectPostgresDatabase";
            if tree
                && reg
                    .sessions
                    .values()
                    .any(|s| s.connection == key && s.database == database && s.pg_live())
            {
                return Ok(value);
            }
            let session_id = id();
            reg.sessions.insert(
                session_id.clone(),
                Arc::new(Session {
                    connection: key.to_owned(),
                    database,
                    tree,
                    backend,
                }),
            );
            if cfg["tool"] == "postgres" {
                self.watch(
                    window.clone(),
                    session_id.clone(),
                    &reg.sessions[&session_id],
                );
                reg.notify(window);
            }
            if !tree {
                return Ok(json!({"id":session_id,"readOnly":read_only}));
            }
        }
        Ok(value)
    }

    fn watch(&self, window: WebviewWindow, key: String, session: &Arc<Session>) {
        let registry = Arc::downgrade(&self.0);
        let weak = Arc::downgrade(session);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                let Some(session) = weak.upgrade() else {
                    return;
                };
                if !session.pg_live() {
                    if let Some(registry) = registry.upgrade() {
                        registry.lock().unwrap().lost(&window, &key);
                    }
                    return;
                }
            }
        });
    }

    async fn execute(
        &self,
        window: &WebviewWindow,
        key: &str,
        action: &str,
        input: &Value,
        request: &str,
    ) -> Result<Value> {
        let (session, cfg, output, mut cancelled) = {
            let mut reg = self.registry();
            let s = reg.session(key)?;
            let cfg = reg.data.config(&s.connection)?.clone();
            let output = if action == "script" && !input["destinationId"].is_null() {
                Some(reg.files.take(key, text(&input["destinationId"])?)?)
            } else {
                None
            };
            let rx = reg.track(request, &s.connection, Some(&s.database), Some(key))?;
            (s, cfg, output, rx)
        };
        let (client, serial) = match &session.backend {
            Backend::Postgres { client, serial } => (client, serial),
            Backend::Other(service) => {
                let task = service.run(action, input);
                let result = tokio::select! {
                    biased;
                    _=cancelled=>return Err("操作已取消。".into()),
                    result=tokio::time::timeout(service::budget(&cfg,120),task)=>result.unwrap_or_else(|_|Err("操作已超时，请检查连接。".into())),
                };
                self.registry().pending.remove(request);
                return result.map_err(|e| pg::public_error(&cfg, e));
            }
        };
        let mut scope = tokio::select! {
            biased;
            _=&mut cancelled=>return Err("操作已取消。".into()),
            lock=serial.lock()=>lock,
        };
        let control = pg::Control::default();
        let response = {
            let task = scope.run(client, action, input, &control, output);
            tokio::pin!(task);
            let limit = if matches!(action, "query" | "explain") {
                30
            } else {
                120
            };
            let interrupted = tokio::select! {
                biased;
                result=&mut task=>Ok(result),
                _=cancelled=>Err("操作已取消。"),
                _=tokio::time::sleep(Duration::from_secs(limit)), if action!="script"=>Err("操作已超时。"),
            };
            match interrupted {
                Ok(result) => result,
                Err(_) if !control.cancel() => task.await,
                Err(reason) => {
                    // Do not poll the operation (especially ROLLBACK) until CancelRequest
                    // has been sent. Never allow a late cancel to reach the next query.
                    let drain = async {
                        let _ = pg::cancel(&cfg, client.cancel_token()).await;
                        task.await
                    };
                    match tokio::time::timeout(Duration::from_secs(8), drain).await {
                        Err(_) => {
                            control.discard();
                            Err(format!(
                                "{reason}未能确认数据库状态，已关闭连接，请重新连接并核对结果。"
                            ))
                        }
                        Ok(Err(e)) if control.discarded() => Err(e),
                        Ok(Err(e)) if action == "script" => Err(format!("{reason} {e}")),
                        // Successful completion wins a late cancel, including autocommit DDL.
                        Ok(Ok(value)) => Ok(value),
                        Ok(Err(error)) if client.is_closed() => {
                            Err(format!("{reason}连接已关闭，请核对操作结果。{error}"))
                        }
                        _ => Err(reason.into()),
                    }
                }
            }
        };
        let mut reg = self.registry();
        reg.pending.remove(request);
        if scope.broken || control.discarded() || client.is_closed() {
            reg.lost(window, key);
        }
        response.map_err(|e| pg::public_error(&cfg, e))
    }
}

impl Registry {
    fn lost(&mut self, window: &WebviewWindow, key: &str) {
        if self.sessions.contains_key(key) {
            self.close(key);
            self.notify(window);
            let _ = window.emit("postgresSessionLost", key);
        }
    }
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
#[cfg(windows)]
fn clipboard(value: &str) -> Result<Value> {
    if value.len() > 32 * 1024 * 1024 {
        return Err("请缩小复制范围。".into());
    }
    clipboard_win::set_clipboard_string(value).map_err(|_| "无法写入剪贴板。")?;
    Ok(Value::Null)
}

#[cfg(not(any(target_os = "macos", windows)))]
fn clipboard(_: &str) -> Result<Value> {
    Err("当前平台不支持写入剪贴板。".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn maintenance_does_not_interrupt_pending_requests() {
        let workspace = Workspace::default();
        let _cancel = workspace.registry().track("req", "db", None, None).unwrap();
        assert!(workspace.ensure_can_exit().is_err());
        workspace.registry().pending.remove("req");
        workspace.ensure_can_exit().unwrap();
    }

    #[test]
    fn summary_and_disconnect() {
        let mut reg = Registry::default();
        let saved = reg
            .data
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
            .data
            .save_query(
                json!({"connectionId":key,"name":"example","database":"two","sql":"SELECT 1"})
            )
            .is_ok());
        assert!(Registry::default().data.profiles.is_empty());
    }
}
