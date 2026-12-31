//! Files can only come from a native picker. The webview receives a display path
//! and a session-scoped ticket, never permission to write a path of its choosing.
mod csv;
mod profiles;

use crate::pg::Result;
pub use csv::{export_csv, Csv};
use encoding_rs::{GB18030, UTF_8};
pub use profiles::{export_connections, import_connections};
use rfd::AsyncFileDialog;
use serde_json::{json, Value};
use std::{
    collections::{HashSet, VecDeque},
    fs::File,
    io::{self, BufWriter, Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
};
use tempfile::NamedTempFile;
use uuid::Uuid;

const MAX_INPUT: u64 = 8 * 1024 * 1024;

pub fn check_profile_fields(value: &Value) -> Result<()> {
    profiles::portable(value).map(|_| ())
}

fn file_error(error: impl std::fmt::Display) -> String {
    format!("文件操作失败：{error}")
}

fn read_limited(path: &Path) -> Result<Vec<u8>> {
    read_bounded(path, MAX_INPUT)
}

pub fn read_bounded(path: &Path, limit: u64) -> Result<Vec<u8>> {
    let file = File::open(path).map_err(file_error)?;
    let meta = file.metadata().map_err(file_error)?;
    let too_large = "文件大小超出允许范围。";
    if !meta.is_file() || meta.len() > limit {
        return Err(too_large.into());
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(file_error)?;
    if bytes.len() as u64 > limit {
        return Err(too_large.into());
    }
    Ok(bytes)
}

fn decode(bytes: &[u8], encoding: &str) -> Result<String> {
    let (codec, input) = match encoding {
        "utf-8" => (UTF_8, bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes)),
        "gb18030" => (GB18030, bytes),
        _ => return Err("请选择 UTF-8 或 GB18030 编码。".into()),
    };
    codec
        .decode_without_bom_handling_and_without_replacement(input)
        .map(|text| text.into_owned())
        .ok_or_else(|| "文件编码不匹配，请更换编码后重试。".into())
}

pub async fn read_csv(encoding: &str) -> Result<Value> {
    if !matches!(encoding, "utf-8" | "gb18030") {
        return Err("请选择 UTF-8 或 GB18030 编码。".into());
    }
    let Some(file) = AsyncFileDialog::new()
        .add_filter("CSV / TSV", &["csv", "tsv", "txt"])
        .pick_file()
        .await
    else {
        return Ok(Value::Null);
    };
    let path = file.path().to_owned();
    let encoding = encoding.to_owned();
    tokio::task::spawn_blocking(move || {
        let text = decode(&read_limited(&path)?, &encoding)?;
        Ok(json!({"name": path.file_name().unwrap_or_default().to_string_lossy(), "text": text}))
    })
    .await
    .map_err(file_error)?
}

fn csv_name(raw: &str) -> Result<String> {
    if raw.is_empty() || raw.encode_utf16().count() > 256 {
        return Err("无效的文件名。".into());
    }
    let clean = raw.replace(|c: char| c <= '\u{1f}' || r#"<>:"/\|?*"#.contains(c), "_");
    let mut name = clean.chars().take(120).collect::<String>();
    name.truncate(name.trim_end_matches(['.', ' ']).len());
    if name.is_empty() {
        name.push_str("results");
    }
    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || matches!(
            stem.as_bytes(),
            [b'C', b'O', b'M', b'1'..=b'9'] | [b'L', b'P', b'T', b'1'..=b'9']
        )
    {
        name.insert(0, '_');
    }
    Ok(format!("{name}.csv"))
}

fn save_dialog() -> AsyncFileDialog {
    let dialog = AsyncFileDialog::new();
    match dirs::download_dir() {
        Some(dir) if dir.is_dir() => dialog.set_directory(dir),
        _ => dialog,
    }
}

async fn csv_dialog(name: &str) -> Result<Option<PathBuf>> {
    #[cfg(feature = "bench-hooks")]
    if name == "results"
        && std::env::var("DEVTOOLS_BENCH_SCENARIO").as_deref() == Ok("services-smoke")
    {
        let dir = std::env::var_os("DEVTOOLS_BENCH_DIR").ok_or("Missing smoke folder")?;
        return Ok(Some(PathBuf::from(dir).join("messages.csv")));
    }
    Ok(save_dialog()
        .set_title("选择 CSV 保存位置")
        .set_file_name(csv_name(name)?)
        .add_filter("CSV", &["csv"])
        .save_file()
        .await
        .map(|f| f.path().to_owned()))
}

struct Destination {
    id: String,
    session: String,
    path: PathBuf,
}

#[derive(Clone, Default)]
pub struct Files(Arc<Mutex<VecDeque<Destination>>>);

impl Files {
    pub async fn choose(&self, session: &str, name: &str) -> Result<Value> {
        let Some(path) = csv_dialog(name).await? else {
            return Ok(Value::Null);
        };
        Ok(self.register(session, path))
    }

    pub(crate) fn register(&self, session: &str, path: PathBuf) -> Value {
        let id = Uuid::new_v4().to_string();
        let response = json!({"id":id, "path":path.to_string_lossy()});
        let mut tickets = self.0.lock().unwrap();
        if tickets.len() >= 64 {
            tickets.pop_front();
        }
        tickets.push_back(Destination {
            id,
            session: session.into(),
            path,
        });
        response
    }

    pub fn discard(&self, session: &str) {
        self.0
            .lock()
            .unwrap()
            .retain(|entry| entry.session != session);
    }

    pub fn take(&self, session: &str, ticket: &str) -> Result<Csv> {
        let tickets = self.0.lock().unwrap();
        let selected = tickets
            .iter()
            .find(|d| d.id == ticket && d.session == session)
            .ok_or("请重新选择保存位置。")?;
        let target = Target::reserve(selected.path.clone())?;
        drop(tickets);
        let file = AtomicFile::create(target)?;
        Ok(Csv::new(file, self.clone(), ticket.to_owned()))
    }
}

// A cancelled operation drops the temporary file and releases its path, keeping
// the original destination and ticket intact for a retry from the same wizard.
static ACTIVE: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(Mutex::default);
struct Target(PathBuf);
impl Target {
    fn reserve(path: PathBuf) -> Result<Self> {
        if !ACTIVE.lock().unwrap().insert(path.clone()) {
            return Err("该文件正在导出，请选择其他保存位置。".into());
        }
        Ok(Self(path))
    }
}
impl Drop for Target {
    fn drop(&mut self) {
        ACTIVE.lock().unwrap().remove(&self.0);
    }
}

struct AtomicFile {
    target: Target,
    writer: BufWriter<NamedTempFile>,
}

impl AtomicFile {
    fn create(target: Target) -> Result<Self> {
        let temp = tempfile::Builder::new()
            .prefix(".devtools-export-")
            .suffix(".tmp")
            .tempfile_in(target.0.parent().ok_or("无效的保存位置。")?)
            .map_err(file_error)?;
        Ok(Self {
            target,
            writer: BufWriter::with_capacity(64 * 1024, temp),
        })
    }

    fn sync(&mut self) -> Result<()> {
        self.writer.flush().map_err(file_error)?;
        self.writer
            .get_ref()
            .as_file()
            .sync_all()
            .map_err(file_error)
    }

    fn publish(self, committed: bool) -> Result<()> {
        let temp = self.writer.into_inner().map_err(file_error)?;
        if let Err(error) = temp.persist(&self.target.0) {
            if !committed {
                return Err(file_error(error.error));
            }
            // A committed write script cannot safely be replayed. Retain its
            // only result even when a late filesystem failure prevents rename.
            let path = error.file.path().to_owned();
            if let Err(failure) = error.file.keep() {
                // keep can fail on Windows while changing file attributes.
                // Closing the file but disabling automatic unlink still leaves
                // the recovery copy available in the destination directory.
                let (file, mut temp_path) = failure.file.into_parts();
                temp_path.disable_cleanup(true);
                drop(file);
            }
            return Err(format!("事务已提交，但 CSV 无法保存到目标位置。请勿重复执行脚本。可从以下临时文件找回结果：{}", path.display()));
        }
        Ok(())
    }
}

fn write_file(
    path: PathBuf,
    write: impl FnOnce(&mut BufWriter<NamedTempFile>) -> io::Result<()>,
) -> Result<()> {
    let mut file = AtomicFile::create(Target::reserve(path)?)?;
    write(&mut file.writer).map_err(file_error)?;
    file.sync()?;
    file.publish(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_strictly_and_strip_only_utf8_bom() {
        assert_eq!(decode(b"\xef\xbb\xbfabc", "utf-8").unwrap(), "abc");
        assert_eq!(decode(b"\xd6\xd0\xce\xc4", "gb18030").unwrap(), "中文");
        assert!(decode(&[0xff], "utf-8").is_err());
        assert!(decode(&[0x81], "gb18030").is_err());
        assert!(decode(&[], "utf-16").is_err());
    }

    #[test]
    fn names_and_file_limits() {
        assert_eq!(csv_name("a/b*. ").unwrap(), "a_b_.csv");
        assert_eq!(csv_name("com9.name").unwrap(), "_com9.name.csv");
        assert_eq!(csv_name("..").unwrap(), "results.csv");
        let oversized = NamedTempFile::new().unwrap();
        oversized.as_file().set_len(MAX_INPUT + 1).unwrap();
        assert!(read_limited(oversized.path()).is_err());
    }
}
