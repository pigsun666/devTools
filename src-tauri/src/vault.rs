//! Independent from Electron safeStorage. Only a random key lives in the OS
//! credential store. The encrypted snapshot is replaced as one atomic unit.
use crate::pg::Result;
use ring::{
    aead,
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::Write,
    path::PathBuf,
};
use tauri::Manager;

const MAGIC: &[u8] = b"DEVTOOLS-PG\x01";

#[derive(Default, Clone, Serialize, Deserialize)]
pub struct Store {
    pub profiles: BTreeMap<String, Value>,
    pub queries: BTreeMap<String, Value>,
}

pub struct Vault {
    path: PathBuf,
    service: String,
    _lock: File,
    key: Option<aead::LessSafeKey>,
}

fn random<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0; N];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| "无法生成安全随机数。")?;
    Ok(bytes)
}

fn make_key(bytes: &[u8]) -> Result<aead::LessSafeKey> {
    aead::UnboundKey::new(&aead::AES_256_GCM, bytes)
        .map(aead::LessSafeKey::new)
        .map_err(|_| "本地凭据密钥无效。".into())
}

fn system_key(service: &str, create: bool) -> Result<aead::LessSafeKey> {
    let entry =
        keyring::Entry::new(service, "postgres-v1").map_err(|_| "无法访问系统凭据存储。")?;
    entry_key(&entry, create)
}

fn entry_key(entry: &keyring::Entry, create: bool) -> Result<aead::LessSafeKey> {
    if !cfg!(any(target_os = "macos", target_os = "windows")) {
        return Err("当前平台没有配置系统凭据存储，无法加密保存。".into());
    }
    let key = match entry.get_secret() {
        Ok(key) => key,
        Err(keyring::Error::NoEntry) if create => {
            let key = random::<32>()?;
            entry
                .set_secret(&key)
                .map_err(|_| "无法将加密密钥保存到系统凭据存储。")?;
            key.to_vec()
        }
        _ => return Err("无法读取系统凭据，请解锁系统钥匙串并重试。".into()),
    };
    make_key(&key)
}

impl Vault {
    pub fn open(window: &tauri::WebviewWindow) -> Result<(Self, Store)> {
        let dir = window.path().app_data_dir().map_err(|e| e.to_string())?;
        let mut vault = Self::lock(dir, &window.config().identifier)?;
        let store = if vault.path.try_exists().map_err(|e| e.to_string())? {
            vault.key = Some(system_key(&vault.service, false)?);
            vault.read()?
        } else {
            Store::default()
        };
        Ok((vault, store))
    }

    fn lock(dir: PathBuf, service: &str) -> Result<Self> {
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let lock = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(dir.join("postgres.lock"))
            .map_err(|e| e.to_string())?;
        lock.try_lock()
            .map_err(|_| "另一个窗口正在使用连接配置，请关闭后重试。")?;
        Ok(Self {
            path: dir.join("postgres.bin"),
            service: service.to_owned(),
            _lock: lock,
            key: None,
        })
    }

    fn read(&self) -> Result<Store> {
        let corrupt = "本地加密配置已损坏或密钥不匹配，未覆盖原文件。";
        let mut bytes = fs::read(&self.path).map_err(|e| e.to_string())?;
        if !bytes.starts_with(MAGIC) || bytes.len() < MAGIC.len() + aead::NONCE_LEN {
            return Err(corrupt.into());
        }
        let (nonce, data) = bytes[MAGIC.len()..].split_at_mut(aead::NONCE_LEN);
        let nonce = aead::Nonce::try_assume_unique_for_key(nonce).map_err(|_| corrupt)?;
        let plaintext = self
            .key
            .as_ref()
            .ok_or(corrupt)?
            .open_in_place(nonce, aead::Aad::from(MAGIC), data)
            .map_err(|_| corrupt)?;
        serde_json::from_slice(plaintext).map_err(|_| corrupt.into())
    }

    pub fn write(&mut self, store: &Store) -> Result<()> {
        if self.key.is_none() {
            self.key = Some(system_key(&self.service, true)?);
        }
        let nonce = random::<{ aead::NONCE_LEN }>()?;
        let mut bytes = serde_json::to_vec(store).map_err(|e| e.to_string())?;
        self.key
            .as_ref()
            .ok_or("缺少加密密钥。")?
            .seal_in_place_append_tag(
                aead::Nonce::assume_unique_for_key(nonce),
                aead::Aad::from(MAGIC),
                &mut bytes,
            )
            .map_err(|_| "加密失败。")?;
        let mut file = tempfile::NamedTempFile::new_in(self.path.parent().unwrap())
            .map_err(|e| e.to_string())?;
        file.write_all(MAGIC)
            .and_then(|_| file.write_all(&nonce))
            .and_then(|_| file.write_all(&bytes))
            .and_then(|_| file.as_file().sync_all())
            .map_err(|e| e.to_string())?;
        file.persist(&self.path).map_err(|e| e.to_string())?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(all(
        feature = "bench-hooks",
        any(target_os = "macos", target_os = "windows")
    ))]
    #[test]
    #[ignore = "creates and removes a temporary credential in the native key store"]
    fn temporary_system_credential() -> Result<()> {
        let dir = tempfile::tempdir().unwrap();
        let mut vault = Vault::lock(dir.path().to_owned(), "dev.devtools.workbench.test")?;
        let service = format!("dev.devtools.workbench.test.{}", uuid::Uuid::new_v4());
        let entry = keyring::Entry::new(&service, "fixture").unwrap();
        assert!(matches!(entry.get_secret(), Err(keyring::Error::NoEntry)));
        vault.key = Some(entry_key(&entry, true)?);
        let result = (|| {
            let mut sample = Store::default();
            sample
                .queries
                .insert("fixture".into(), Value::from("SELECT 42"));
            vault.write(&sample)?;
            drop(vault);
            let mut reopened = Vault::lock(dir.path().to_owned(), "dev.devtools.workbench.test")?;
            reopened.key = Some(entry_key(&entry, false)?);
            reopened.read()
        })();
        entry.delete_credential().map_err(|e| e.to_string())?;
        assert_eq!(result?.queries["fixture"], "SELECT 42");
        Ok(())
    }

    #[test]
    fn encrypted_round_trip_and_corruption() {
        let dir = tempfile::tempdir().unwrap();
        let mut vault = Vault::lock(dir.path().to_owned(), "dev.devtools.workbench.test").unwrap();
        assert!(Vault::lock(dir.path().to_owned(), "dev.devtools.workbench.test").is_err());
        let key = random::<32>().unwrap();
        vault.key = Some(make_key(&key).unwrap());
        let mut store = Store::default();
        store.profiles.insert(
            "test".into(),
            serde_json::json!({"password":"fixture-passphrase"}),
        );
        store
            .queries
            .insert("q".into(), serde_json::json!("select 42"));
        vault.write(&store).unwrap();
        let first = fs::read(&vault.path).unwrap();
        assert!(!String::from_utf8_lossy(&first).contains("fixture-passphrase"));
        vault.write(&store).unwrap();
        drop(vault);
        let mut vault = Vault::lock(dir.path().to_owned(), "dev.devtools.workbench.test").unwrap();
        vault.key = Some(make_key(&key).unwrap());
        let mut second = fs::read(&vault.path).unwrap();
        assert_ne!(first, second);
        let data = vault.read().unwrap();
        assert_eq!(data.queries, store.queries);
        assert_eq!(data.profiles, store.profiles);
        second[MAGIC.len() + 12] ^= 1;
        fs::write(&vault.path, second).unwrap();
        assert!(vault.read().is_err());
    }
}
