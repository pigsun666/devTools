use super::{
    name, raw_value,
    records::{self, Message},
    topic_id,
    wire::{check, Broker},
    Kafka, Leaders,
};
use crate::pg::Result;
use bytes::{Bytes, BytesMut};
use futures_util::{stream, StreamExt, TryStreamExt};
use kafka_protocol::{
    messages::{
        fetch_request::{FetchPartition, FetchTopic},
        produce_request::{PartitionProduceData, TopicProduceData},
        FetchRequest, ProduceRequest,
    },
    records::{Compression, Record, RecordBatchEncoder, RecordEncodeOptions, TimestampType},
};
use serde_json::{json, Map, Value};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_BYTES: usize = 4 * 1024 * 1024;
const MISSING: &str = "Topic 不包含此分区。";
const BAD_VALUE: &str = "消息必须为文本，且键和值分别不得超过 4 MB。";

pub(super) fn partition(value: &Value) -> Result<i32> {
    value
        .as_u64()
        .and_then(|p| i32::try_from(p).ok())
        .ok_or_else(|| "分区超出允许范围。".to_owned())
}

pub(super) fn select(leaders: &mut Leaders, input: &Value) -> Result<()> {
    if let Some(p) = input.get("partition").filter(|p| *p != "all") {
        let id = partition(p)?;
        if !leaders.contains_key(&id) {
            return Err(MISSING.into());
        }
        leaders.retain(|&key, _| key == id);
    }
    Ok(())
}

fn millis(value: &Value) -> Result<i64> {
    value
        .as_i64()
        .filter(|v| (0..=9_007_199_254_740_991).contains(v))
        .ok_or_else(|| "时间戳超出允许范围。".to_owned())
}

#[derive(Clone, Copy)]
pub(super) enum Start {
    Earliest,
    Latest,
    Offset(i64),
    Timestamp(i64),
}
impl Start {
    pub(super) fn parse(input: &Value) -> Result<Self> {
        match input["start"].as_str() {
            Some("earliest") => Ok(Self::Earliest),
            Some("latest") => Ok(Self::Latest),
            Some("offset") => {
                let raw = input["offset"]
                    .as_str()
                    .filter(|s| {
                        (1..=19).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit())
                    })
                    .ok_or("请输入非负整数 Offset。")?;
                Ok(Self::Offset(raw.parse().unwrap_or(i64::MAX)))
            }
            Some("timestamp") => Ok(Self::Timestamp(millis(&input["timestamp"])?)),
            _ => Err("请选择起始读取位置。".into()),
        }
    }
}

struct Query<'a> {
    topic: &'a str,
    limit: usize,
    start: Start,
    after: Option<i64>,
    before: Option<i64>,
    search: String,
}

impl<'a> Query<'a> {
    fn parse(input: &'a Value) -> Result<Self> {
        let topic = name(&input["topic"], "Topic")?;
        let limit = match input.get("limit") {
            None | Some(Value::Null) => 50,
            Some(v) => v
                .as_u64()
                .filter(|v| (1..=200).contains(v))
                .ok_or("读取数量超出允许范围。")? as usize,
        };
        let start = Start::parse(input)?;
        let mut after = input.get("fromTimestamp").map(millis).transpose()?;
        if let Start::Timestamp(t) = start {
            after = Some(after.unwrap_or(0).max(t))
        }
        let before = input.get("toTimestamp").map(millis).transpose()?;
        if matches!((after,before),(Some(a),Some(b)) if a>b) {
            return Err("结束时间不能早于开始时间。".into());
        }
        let search = input
            .get("search")
            .map(|v| {
                v.as_str()
                    .filter(|s| s.len() <= 16384)
                    .ok_or("检索内容过长或格式错误。")
            })
            .transpose()?
            .unwrap_or_default()
            .to_lowercase();
        Ok(Self {
            topic,
            limit,
            start,
            after,
            before,
            search,
        })
    }

    fn matches(&self, row: &Value) -> bool {
        fn contains(value: &Value, needle: &str) -> bool {
            match value {
                Value::Array(values) => values.iter().any(|v| contains(v, needle)),
                _ => value["text"]
                    .as_str()
                    .is_some_and(|s| s.to_lowercase().contains(needle)),
            }
        }
        self.search.is_empty()
            || contains(&row["key"], &self.search)
            || contains(&row["value"], &self.search)
            || row["headers"].as_object().is_some_and(|headers| {
                headers.iter().any(|(k, v)| {
                    k.to_lowercase().contains(&self.search) || contains(v, &self.search)
                })
            })
    }
}

struct Row {
    value: Value,
    key: (i64, i32, i64),
    bytes: usize,
}

fn trim(rows: &mut Vec<Row>, query: &Query<'_>) -> Result<()> {
    let latest = matches!(query.start, Start::Latest);
    if latest {
        rows.reverse()
    }
    let mut bytes = 0;
    let mut n = 0;
    for row in rows.iter().take(query.limit) {
        bytes += row.bytes;
        if bytes > MAX_BYTES {
            if n == 0 {
                return Err("单条消息超过 4 MB，无法在工作区预览。".into());
            }
            break;
        }
        n += 1;
    }
    rows.truncate(n);
    if latest {
        rows.reverse()
    }
    Ok(())
}

impl Kafka {
    pub(super) async fn browse(&self, input: &Value) -> Result<Value> {
        let query = Query::parse(input)?;
        let mut leaders = self.leaders(query.topic).await?;
        select(&mut leaders, input)?;
        let many = leaders.len() > 1;
        let (mut low, high) = tokio::try_join!(
            self.partition_offsets(&leaders, query.topic, -2),
            self.partition_offsets(&leaders, query.topic, -1)
        )?;
        if let Some(t) = query.after {
            let positions = self.partition_offsets(&leaders, query.topic, t).await?;
            for (&id, min) in &mut low {
                let pos = positions[&id];
                *min = if pos < 0 { high[&id] } else { (*min).max(pos) };
            }
        }
        let mut results = stream::iter(leaders)
            .map(|(id, peer)| self.partition_rows(&query, id, peer, low[&id], high[&id]))
            .buffer_unordered(4);
        let mut rows = Vec::new();
        while let Some(part) = results.try_next().await? {
            rows.extend(part);
            if many {
                rows.sort_by_key(|row| row.key);
                trim(&mut rows, &query)?;
            }
        }
        Ok(Value::Array(rows.into_iter().map(|r| r.value).collect()))
    }

    async fn partition_rows(
        &self,
        q: &Query<'_>,
        id: i32,
        peer: Broker,
        mut min: i64,
        mut end: i64,
    ) -> Result<Vec<Row>> {
        if let Start::Offset(offset) = q.start {
            min = min.max(offset)
        }
        let latest = matches!(q.start, Start::Latest);
        let mut rows = Vec::new();
        // Work backwards in progressively larger windows for a filtered tail.
        let mut width = q.limit as i64;
        while min < end && rows.len() < q.limit {
            let mut from = if latest {
                min.max(end.saturating_sub(width))
            } else {
                min
            };
            let window_start = from;
            let mut window = Vec::new();
            while from < end {
                let req = FetchRequest::default()
                    .with_replica_id((-1).into())
                    .with_max_wait_ms(500)
                    .with_min_bytes(1)
                    .with_max_bytes(MAX_BYTES as i32)
                    .with_isolation_level(1)
                    .with_session_epoch(-1)
                    .with_topics(vec![FetchTopic::default()
                        .with_topic(topic_id(q.topic))
                        .with_partitions(vec![FetchPartition::default()
                            .with_partition(id)
                            .with_fetch_offset(from)
                            .with_partition_max_bytes(MAX_BYTES as i32)])]);
                let fetch = self.client.call(&peer, req, 4, 12).await?;
                check(fetch.error_code)?;
                let part = fetch
                    .responses
                    .into_iter()
                    .flat_map(|t| t.partitions)
                    .find(|p| p.partition_index == id)
                    .ok_or(MISSING)?;
                check(part.error_code)?;
                let upper = end.min(part.last_stable_offset);
                let mut batch = Vec::new();
                let mut size = 0;
                let mut resume = None;
                let next = records::decode(
                    part.records.unwrap_or_default(),
                    part.aborted_transactions.unwrap_or_default(),
                    |record| {
                        if record.offset >= upper {
                            return Ok(false);
                        }
                        if record.offset < from
                            || q.after.is_some_and(|t| record.timestamp < t)
                            || q.before.is_some_and(|t| record.timestamp > t)
                        {
                            return Ok(true);
                        }
                        if !latest && q.search.is_empty() && batch.len() + window.len() >= q.limit {
                            return Ok(false);
                        }
                        if batch.len() >= 200 || size + record.size() > MAX_BYTES {
                            if batch.is_empty() && window.is_empty() && rows.is_empty() {
                                return Err("单条消息超过 4 MB，无法在工作区预览。".into());
                            }
                            resume = Some(record.offset);
                            return Ok(false);
                        }
                        size += record.size();
                        batch.push(record);
                        Ok(true)
                    },
                )?;
                let mut decoded = stream::iter(batch)
                    .map(|record| self.describe(q.topic, id, record))
                    .buffered(8);
                while let Some(row) = decoded.next().await {
                    if q.matches(&row.value) {
                        window.push(row)
                    }
                    if !latest && window.len() == q.limit {
                        break;
                    }
                }
                let n = window.len();
                trim(&mut window, q)?;
                if !latest && (window.len() == q.limit || n > window.len()) {
                    break;
                }
                match resume.or(next) {
                    Some(next) if next > from && next < upper => from = next,
                    _ => break,
                }
            }
            window.extend(rows);
            rows = window;
            let n = rows.len();
            trim(&mut rows, q)?;
            if !latest || n > rows.len() {
                break;
            }
            end = window_start;
            width = (width * 2).min(8192);
        }
        Ok(rows)
    }

    async fn describe(&self, topic: &str, id: i32, record: Message) -> Row {
        let bytes = record.size();
        let (key, value) = tokio::join!(
            self.registry.message(topic, record.key.as_deref(), "key"),
            self.registry
                .message(topic, record.value.as_deref(), "value")
        );
        let mut headers = Map::<String, Value>::new();
        for (name, bytes) in record.headers {
            let raw = bytes.as_deref().map_or(Value::Null, raw_value);
            match headers.get_mut(&name) {
                None => {
                    headers.insert(name, raw);
                }
                Some(Value::Array(values)) => values.push(raw),
                Some(value) => *value = Value::Array(vec![value.take(), raw]),
            }
        }
        let value = json!({"partition":id,"offset":record.offset.to_string(),"timestamp":record.timestamp.to_string(),"key":key,"value":value,"headers":headers});
        Row {
            value,
            key: (record.timestamp, id, record.offset),
            bytes,
        }
    }

    pub(super) async fn send(&self, input: &Value) -> Result<Value> {
        let topic = name(&input["topic"], "Topic")?;
        let record = outgoing(input)?;
        let explicit = input.get("partition").map(partition).transpose()?;
        let peers = self.leaders(topic).await?;
        let id = explicit.unwrap_or_else(|| {
            let hash = record
                .key
                .as_ref()
                .map_or_else(|| uuid::Uuid::new_v4().as_u128() as u32, |k| murmur2(k));
            (hash & 0x7fff_ffff) as i32 % peers.len() as i32
        });
        let peer = peers.get(&id).ok_or(MISSING)?;
        let mut batch = BytesMut::new();
        RecordBatchEncoder::encode(
            &mut batch,
            std::iter::once(&record),
            &RecordEncodeOptions {
                version: 2,
                compression: Compression::None,
            },
        )
        .map_err(|_| "Kafka 消息编码失败。")?;
        let part = PartitionProduceData::default()
            .with_index(id)
            .with_records(Some(batch.freeze()));
        let req = ProduceRequest::default()
            .with_acks(-1)
            .with_timeout_ms(self.client.timeout.as_millis() as i32)
            .with_topic_data(vec![TopicProduceData::default()
                .with_name(topic_id(topic))
                .with_partition_data(vec![part])]);
        let response = self.client.call(peer, req, 3, 9).await?;
        let p = response
            .responses
            .into_iter()
            .flat_map(|t| t.partition_responses)
            .find(|p| p.index == id)
            .ok_or("Kafka 未确认消息写入。")?;
        check(p.error_code)?;
        Ok(
            json!([{"topicName":topic,"partition":id,"baseOffset":p.base_offset.to_string(),"errorCode":0,"logAppendTime":p.log_append_time_ms.to_string(),"logStartOffset":p.log_start_offset.to_string()}]),
        )
    }
}

fn outgoing(input: &Value) -> Result<Record> {
    fn payload(value: &Value) -> Result<Bytes> {
        value
            .as_str()
            .filter(|s| s.len() <= MAX_BYTES)
            .map(|s| Bytes::copy_from_slice(s.as_bytes()))
            .ok_or_else(|| BAD_VALUE.into())
    }
    let value = Some(payload(&input["value"])?);
    let key = input.get("key").map(payload).transpose()?;
    let headers = input
        .get("headers")
        .filter(|v| !v.is_null())
        .map(|v| v.as_object().ok_or("Headers 必须是文本键值对对象。"))
        .transpose()?;
    if let Some(headers) = headers {
        if headers.len() > 64
            || headers.iter().any(|(k, v)| {
                k.is_empty()
                    || k.encode_utf16().count() > 255
                    || v.as_str().is_none_or(|s| s.encode_utf16().count() > 16384)
            })
        {
            return Err("Headers 必须是最多 64 个文本键值对。".into());
        }
    }
    let headers = headers
        .into_iter()
        .flatten()
        .map(|(k, v)| {
            (
                k.clone().into(),
                Some(Bytes::copy_from_slice(v.as_str().unwrap().as_bytes())),
            )
        })
        .collect();
    Ok(Record {
        transactional: false,
        control: false,
        partition_leader_epoch: -1,
        producer_id: -1,
        producer_epoch: -1,
        timestamp_type: TimestampType::Creation,
        offset: 0,
        sequence: -1,
        timestamp: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64,
        key,
        value,
        headers,
    })
}

// Kafka's Java and KafkaJS producers use this non-cryptographic hash for key routing.
fn murmur2(key: &[u8]) -> u32 {
    const M: u32 = 0x5bd1e995;
    let mut hash = 0x9747b28c ^ key.len() as u32;
    let (chunks, tail) = key.as_chunks::<4>();
    for &bytes in chunks {
        let k = u32::from_le_bytes(bytes).wrapping_mul(M);
        hash = hash.wrapping_mul(M) ^ (k ^ (k >> 24)).wrapping_mul(M);
    }
    if !tail.is_empty() {
        for (index, &byte) in tail.iter().enumerate() {
            hash ^= u32::from(byte) << (index * 8);
        }
        hash = hash.wrapping_mul(M);
    }
    hash = (hash ^ (hash >> 13)).wrapping_mul(M);
    hash ^ (hash >> 15)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keyed_partition_matches_kafkajs() {
        for (key, expected) in [
            ("", 275646681),
            ("a", 2731586172),
            ("ab", 316155434),
            ("abc", 479470107),
            ("abcd", 2971317748),
            ("abcde", 461995741),
            ("键11值", 2476522887),
        ] {
            assert_eq!(murmur2(key.as_bytes()), expected);
        }
    }

    #[test]
    fn validates_size_filters_and_times() {
        for input in [
            json!({"value":null}),
            json!({"value":"a","key":null}),
            json!({"value":"a","headers":{"":"bad"}}),
            json!({"value":"a","headers":{"ok":"a".repeat(16385)}}),
            json!({"value":"汉".repeat(MAX_BYTES/3+1)}),
        ] {
            assert!(outgoing(&input).is_err());
        }
        assert!(Query::parse(&json!({"topic":"t","start":"earliest","limit":201})).is_err());
        assert!(Query::parse(
            &json!({"topic":"t","start":"latest","fromTimestamp":9,"toTimestamp":8})
        )
        .is_err());
    }

    #[test]
    fn all_batch_compressions_roundtrip_and_corruption_is_rejected() {
        let record = outgoing(&json!({"value":"测试压缩","headers":{"flag":"OK"}})).unwrap();
        for compression in [
            Compression::None,
            Compression::Gzip,
            Compression::Snappy,
            Compression::Lz4,
            Compression::Zstd,
        ] {
            let mut batch = BytesMut::new();
            RecordBatchEncoder::encode(
                &mut batch,
                std::iter::once(&record),
                &RecordEncodeOptions {
                    version: 2,
                    compression,
                },
            )
            .unwrap();
            let mut count = 0;
            records::decode(batch.clone().freeze(), Vec::new(), |m| {
                assert_eq!(m.value, record.value);
                assert_eq!(m.headers[0].1.as_deref(), Some(b"OK".as_slice()));
                count += 1;
                Ok(true)
            })
            .unwrap();
            assert_eq!(count, 1);
            *batch.last_mut().unwrap() ^= 1;
            assert!(records::decode(batch.freeze(), Vec::new(), |_| Ok(true))
                .unwrap_err()
                .contains("校验"));
        }
    }
}
