//! Confluent wire-format preview. Failures must never discard the raw message
//! or expose the Registry's URL, response body, or credentials in the UI.
mod reader;
#[cfg(test)]
mod tests;

use super::raw_value;
use crate::pg;
use reader::Reader;
use reqwest::{redirect::Policy, Client, Url};
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::{HashMap, VecDeque},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

const MAX_RESPONSE: usize = 2 * 1024 * 1024;
const MAX_SCHEMA_BYTES: usize = 8 * 1024 * 1024;
const MAX_REFERENCES: usize = 64;
const BAD_URL: &str = "Schema Registry 地址须使用 HTTP(S)，认证信息请单独填写。";

fn endpoint(cfg: &Value) -> pg::Result<Option<Url>> {
    let Some(value) = cfg.get("registryUrl") else {
        return Ok(None);
    };
    let text = value.as_str().ok_or(BAD_URL)?;
    if text.is_empty() {
        return Ok(None);
    }
    if text.len() > 2048 || text.chars().any(char::is_control) {
        return Err(BAD_URL.into());
    }
    let url = Url::parse(text).map_err(|_| BAD_URL)?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(BAD_URL.into());
    }
    Ok(Some(url))
}

pub(crate) fn validate(cfg: &Value) -> pg::Result<()> {
    endpoint(cfg).map(|_| ())
}

pub struct Registry(Option<Box<Remote>>);

struct Remote {
    client: Client,
    base: Url,
    auth: Option<(String, String)>,
    readers: Mutex<VecDeque<Cached>>,
}

struct Cached {
    subject: String,
    id: u32,
    bytes: usize,
    reader: Result<Arc<Reader>, Failure>,
    expires: Option<Instant>,
}

#[derive(Deserialize)]
struct Document {
    #[serde(rename = "schemaType")]
    kind: Option<String>,
    schema: String,
    #[serde(default)]
    references: Vec<Reference>,
}

#[derive(Deserialize, Clone, PartialEq)]
struct Reference {
    name: String,
    subject: String,
    version: u32,
}

#[derive(Clone, Copy)]
enum Failure {
    Http(u16),
    Invalid,
}
use Failure::Invalid;

impl Registry {
    pub fn new(cfg: &Value) -> pg::Result<Self> {
        let Some(base) = endpoint(cfg)? else {
            return Ok(Self(None));
        };
        let client = Client::builder()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(4))
            .build()
            .map_err(|_| "无法初始化 Schema Registry 客户端。")?;
        let auth = cfg["registryUsername"]
            .as_str()
            .filter(|name| !name.is_empty())
            .map(|name| {
                (
                    name.to_owned(),
                    cfg["registryPassword"]
                        .as_str()
                        .unwrap_or_default()
                        .to_owned(),
                )
            });
        Ok(Self(Some(Box::new(Remote {
            client,
            base,
            auth,
            readers: Mutex::default(),
        }))))
    }

    pub async fn message(&self, topic: &str, bytes: Option<&[u8]>, kind: &str) -> Value {
        let Some(bytes) = bytes else {
            return Value::Null;
        };
        let mut raw = raw_value(bytes);
        let Some(remote) = &self.0 else { return raw };
        let [0, a, b, c, d, payload @ ..] = bytes else {
            return raw;
        };
        let id = u32::from_be_bytes([*a, *b, *c, *d]);
        let subject = format!("{topic}-{kind}");
        let decoded = remote
            .reader(&subject, id)
            .await
            .and_then(|r| r.decode(payload).ok_or(Invalid));
        match decoded {
            Ok((format, text)) => {
                raw["format"] = format.into();
                raw["text"] = text.into();
            }
            Err(Failure::Http(status)) => {
                raw["decodeError"] = format!("Schema Registry 解码失败 (HTTP {status})。").into()
            }
            Err(Invalid) => {
                raw["decodeError"] =
                    "无法解码消息。请检查 Registry 凭据、Schema 类型、引用和消息内容。".into()
            }
        }
        raw
    }
}

impl Remote {
    async fn fetch(&self, url: Url, used: &mut usize) -> Result<Document, Failure> {
        let mut req = self.client.get(url);
        if let Some((name, password)) = &self.auth {
            req = req.basic_auth(name, Some(password));
        }
        let mut res = req.send().await.map_err(|_| Invalid)?;
        if !res.status().is_success() {
            return Err(Failure::Http(res.status().as_u16()));
        }
        let limit = MAX_RESPONSE.min(MAX_SCHEMA_BYTES - *used);
        if res.content_length().is_some_and(|n| n > limit as u64) {
            return Err(Invalid);
        }
        let mut data = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(|_| Invalid)? {
            if data.len() + chunk.len() > limit {
                return Err(Invalid);
            }
            data.extend_from_slice(&chunk);
        }
        *used += data.len();
        serde_json::from_slice(&data).map_err(|_| Invalid)
    }

    async fn reader(&self, subject: &str, id: u32) -> Result<Arc<Reader>, Failure> {
        // Serialize misses as one page can contain many records with the same ID.
        // Cache compiled readers only within this connection and subject.
        let mut readers = self.readers.lock().await;
        readers.retain(|r| r.expires.is_none_or(|expiry| expiry > Instant::now()));
        if let Some(hit) = readers
            .iter()
            .find(|item| item.id == id && item.subject == subject)
        {
            return hit.reader.clone();
        }
        // Coalesce repeated failures briefly so an unavailable Registry cannot
        // spend the entire Kafka browse deadline retrying the same schema.
        let (reader, bytes, expires) =
            match tokio::time::timeout(Duration::from_secs(12), self.load(subject, id))
                .await
                .unwrap_or(Err(Invalid))
            {
                Ok((reader, bytes)) => (Ok(Arc::new(reader)), bytes, None),
                Err(failure) => (
                    Err(failure),
                    0,
                    Some(Instant::now() + Duration::from_secs(5)),
                ),
            };
        while readers.len() >= 128
            || readers.iter().map(|r| r.bytes).sum::<usize>() + bytes > 2 * MAX_SCHEMA_BYTES
        {
            readers.pop_front();
        }
        readers.push_back(Cached {
            subject: subject.into(),
            id,
            bytes,
            expires,
            reader: reader.clone(),
        });
        reader
    }

    async fn load(&self, subject: &str, id: u32) -> Result<(Reader, usize), Failure> {
        let mut used = 0;
        let mut url = self.base.clone();
        url.path_segments_mut()
            .map_err(|_| Invalid)?
            .pop_if_empty()
            .extend(["schemas", "ids", &id.to_string()]);
        url.query_pairs_mut().append_pair("subject", subject);
        let mut root = self.fetch(url.clone(), &mut used).await?;
        if root.kind.as_deref() == Some("JSON") {
            return Ok((Reader::Json, used));
        }
        if root.kind.as_deref() == Some("PROTOBUF") {
            url.query_pairs_mut().append_pair("format", "serialized");
            // Confluent supplies a FileDescriptorProto. Some registries return
            // .proto source even when "serialized" is explicitly requested.
            let serialized = self.fetch(url, &mut used).await?;
            root.schema = serialized.schema;
            if !serialized.references.is_empty() {
                root.references = serialized.references;
            }
        } else if root.kind.as_deref().is_some_and(|k| k != "AVRO") {
            return Err(Invalid);
        }
        let mut pending = std::mem::take(&mut root.references);
        let mut seen = HashMap::new();
        let mut deps = HashMap::new();
        while let Some(reference) = pending.pop() {
            if let Some(previous) = seen.get(&reference.name) {
                if previous != &reference {
                    return Err(Invalid);
                }
                continue;
            }
            if seen.len() >= MAX_REFERENCES
                || reference.name.is_empty()
                || matches!(reference.subject.as_str(), "" | "." | "..")
                || reference.version == 0
            {
                return Err(Invalid);
            }
            let mut url = self.base.clone();
            url.path_segments_mut()
                .map_err(|_| Invalid)?
                .pop_if_empty()
                .extend([
                    "subjects",
                    &reference.subject,
                    "versions",
                    &reference.version.to_string(),
                ]);
            let doc = self.fetch(url, &mut used).await?;
            pending.extend(doc.references.iter().cloned());
            deps.insert(reference.name.clone(), doc);
            seen.insert(reference.name.clone(), reference);
        }
        let reader = tokio::task::spawn_blocking(move || Reader::compile(root, deps))
            .await
            .map_err(|_| Invalid)?
            .ok_or(Invalid)?;
        Ok((reader, used))
    }
}
