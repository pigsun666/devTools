//! The renderer sees only counts, IDs and its own localStorage entries.
//! A one-use ticket binds confirmation to the exact authenticated snapshot.
use super::{files, id, Registry, Result, Workspace};
use crate::migration::{self, Import, Summary};
use rfd::AsyncFileDialog;
use serde_json::{json, Value};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tauri::WebviewWindow;

const EXPIRES: Duration = Duration::from_secs(300);
const STALE: &str = "迁移预览已失效，请重新选择文件。";

pub(super) struct Preview {
    token: String,
    expires: Instant,
    source: Import,
    summary: Summary,
}

impl Registry {
    fn preview(&mut self, source: Import) -> Result<Value> {
        self.migration = None;
        let summary = migration::merge(&mut self.data.clone(), &source)?;
        let token = id();
        let result = json!({
            "token": token, "summary": summary, "empty": self.data.profiles.is_empty(),
            "profiles": source.profiles.iter().map(|p| json!({"id":p["id"],"tool":p["tool"]})).collect::<Vec<_>>(),
            "storage": source.storage,
        });
        self.migration = Some(Preview {
            token,
            source,
            summary,
            expires: Instant::now() + EXPIRES,
        });
        Ok(result)
    }

    pub(super) fn discard_migration(&mut self, token: &str) {
        if self.migration.as_ref().is_some_and(|p| p.token == token) {
            self.migration = None;
        }
    }

    fn commit_migration(&mut self, token: &str) -> Result<Value> {
        if !self.sessions.is_empty() {
            return Err("请先关闭工作区并断开所有连接，再迁移数据。".into());
        }
        if !self.migration.as_ref().is_some_and(|p| p.token == token) {
            return Err(STALE.into());
        }
        let preview = self.migration.take().ok_or(STALE)?;
        if preview.expires <= Instant::now() {
            return Err(STALE.into());
        }
        self.edit(|store| {
            if migration::merge(store, &preview.source)? != preview.summary {
                return Err("连接或收藏查询已变化，请重新预览迁移文件。".into());
            }
            Ok(Value::Null)
        })
    }
}

impl Workspace {
    pub(super) async fn inspect_migration(
        &self,
        window: &WebviewWindow,
        password: &str,
    ) -> Result<Value> {
        let Some(file) = AsyncFileDialog::new()
            .set_parent(window)
            .add_filter("DevTools Workbench", &["dtmigration"])
            .pick_file()
            .await
        else {
            return Ok(Value::Null);
        };
        let password = password.to_owned();
        let source = tokio::task::spawn_blocking(move || {
            let bytes = files::read_bounded(file.path(), migration::MAX_FILE_BYTES as u64)?;
            migration::decode(&bytes, &password)
        })
        .await
        .map_err(|_| "无法读取迁移文件。")??;
        let result = self.registry().preview(source)?;
        let token = result["token"].as_str().ok_or(STALE)?.to_owned();
        let workspace = Arc::downgrade(&self.0);
        tokio::spawn(async move {
            tokio::time::sleep(EXPIRES).await;
            if let Some(registry) = workspace.upgrade() {
                if let Ok(mut reg) = registry.lock() {
                    reg.discard_migration(&token);
                }
            }
        });
        Ok(result)
    }

    pub fn commit_migration(&self, token: Option<&Value>) -> Result<Value> {
        self.registry()
            .commit_migration(token.and_then(Value::as_str).ok_or(STALE)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::Store;

    fn fixture() -> Import {
        let profile = id();
        Import {
            profiles: vec![json!({"id":profile,"tool":"postgres","password":"secret-password"})],
            queries: vec![json!({"id":id(),"connectionId":profile,"sql":"private-sql"})],
            storage: Default::default(),
        }
    }

    #[test]
    fn previews_are_private_cancellable_and_one_use() {
        let mut reg = Registry::default();
        let preview = reg.preview(fixture()).unwrap();
        assert!(!preview.to_string().contains("secret-password"));
        assert!(!preview.to_string().contains("private-sql"));
        assert!(reg.data.profiles.is_empty());
        let token = preview["token"].as_str().unwrap();
        reg.discard_migration(token);
        assert!(reg.commit_migration(token).is_err());
        let newer = reg.preview(fixture()).unwrap();
        reg.discard_migration(token);
        assert!(reg.commit_migration(token).is_err());
        let token = newer["token"].as_str().unwrap();
        reg.commit_migration(token).unwrap();
        assert_eq!((reg.data.profiles.len(), reg.data.queries.len()), (1, 1));
        assert!(reg.commit_migration(token).is_err());
    }

    #[test]
    fn stale_and_expired_previews_leave_the_vault_unchanged() {
        let mut reg = Registry::default();
        let preview = reg.preview(fixture()).unwrap();
        reg.migration.as_mut().unwrap().expires = Instant::now();
        assert!(reg
            .commit_migration(preview["token"].as_str().unwrap())
            .is_err());
        assert!(reg.data.profiles.is_empty());
        let preview = reg.preview(fixture()).unwrap();
        let mut changed = Store::default();
        migration::merge(&mut changed, &reg.migration.as_ref().unwrap().source).unwrap();
        reg.data.profiles = changed.profiles;
        assert!(reg
            .commit_migration(preview["token"].as_str().unwrap())
            .is_err());
        assert!(reg.data.queries.is_empty());
    }
}
