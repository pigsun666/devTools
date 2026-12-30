//! Decode v2 batches with ordered, nullable headers. kafka-protocol's high-level Record
//! stores headers in a map, which loses repeated keys, so only the batch framing and
//! record fields are read here. Compression and varints use library implementations.
use crate::pg::Result;
use bytes::{Buf, Bytes};
use kafka_protocol::{
    compression::{Decompressor, Gzip, Lz4, Snappy, Zstd},
    messages::fetch_response::AbortedTransaction,
};
use prost::encoding::decode_varint;
use std::collections::HashSet;

const INVALID: &str = "Kafka 消息批次无效。";

pub(super) struct Message {
    pub(super) timestamp: i64,
    pub(super) offset: i64,
    pub(super) key: Option<Bytes>,
    pub(super) value: Option<Bytes>,
    pub(super) headers: Vec<(String, Option<Bytes>)>,
}

impl Message {
    pub(super) fn size(&self) -> usize {
        self.key.as_ref().map_or(0, Bytes::len)
            + self.value.as_ref().map_or(0, Bytes::len)
            + self
                .headers
                .iter()
                .filter_map(|(_, v)| v.as_ref().map(Bytes::len))
                .sum::<usize>()
    }
}

fn signed(data: &mut Bytes) -> Result<i64> {
    let x = decode_varint(data).map_err(|_| INVALID)?;
    Ok(((x >> 1) as i64) ^ -((x & 1) as i64))
}

fn field(data: &mut Bytes) -> Result<Option<Bytes>> {
    let len = signed(data)?;
    if len == -1 {
        return Ok(None);
    }
    let n = usize::try_from(len).map_err(|_| INVALID)?;
    if n > data.len() {
        return Err(INVALID.into());
    }
    Ok(Some(data.split_to(n)))
}

fn message(data: &mut Bytes, base: i64, start: i64, append: Option<i64>) -> Result<Message> {
    let mut row = field(data)?.filter(|b| !b.is_empty()).ok_or(INVALID)?;
    row.advance(1); // record attributes
    let timestamp = start.checked_add(signed(&mut row)?).ok_or(INVALID)?;
    let offset = base.checked_add(signed(&mut row)?).ok_or(INVALID)?;
    let key = field(&mut row)?;
    let value = field(&mut row)?;
    let count = usize::try_from(signed(&mut row)?).map_err(|_| INVALID)?;
    if count > row.len() / 2 {
        return Err(INVALID.into());
    }
    let mut headers = Vec::new();
    for _ in 0..count {
        let key = field(&mut row)?.ok_or(INVALID)?;
        let name = std::str::from_utf8(&key).map_err(|_| INVALID)?;
        headers.push((name.to_owned(), field(&mut row)?));
    }
    if !row.is_empty() {
        return Err(INVALID.into());
    }
    Ok(Message {
        timestamp: append.unwrap_or(timestamp),
        offset,
        key,
        value,
        headers,
    })
}

fn decompress(mut data: Bytes, method: i16) -> Result<Bytes> {
    match method {
        0 => return Ok(data),
        1 => Gzip::decompress(&mut data, |raw| Ok(raw.clone())),
        2 => Snappy::decompress(&mut data, |raw| Ok(raw.clone())),
        3 => Lz4::decompress(&mut data, |raw| Ok(raw.clone())),
        4 => Zstd::decompress(&mut data, |raw| Ok(raw.clone())),
        _ => return Err("不支持的 Kafka 压缩格式。".into()),
    }
    .map_err(|_| "Kafka 消息解压失败。".into())
}

// Kafka returns aborted transactions ordered by first offset. A control batch ends
// the preceding transaction for that producer; later commits from it remain visible.
pub(super) fn decode(
    mut data: Bytes,
    mut aborted: Vec<AbortedTransaction>,
    mut visit: impl FnMut(Message) -> Result<bool>,
) -> Result<Option<i64>> {
    aborted.sort_by_key(|tx| tx.first_offset);
    let mut transactions = aborted.into_iter().peekable();
    let mut hidden = HashSet::new();
    let mut next = None;
    while !data.is_empty() {
        if data.len() < 12 {
            return Err(INVALID.into());
        }
        let base = data.get_i64();
        let size = data.get_i32();
        if size < 49 || size as usize > data.len() {
            return Err(INVALID.into());
        }
        let mut batch = data.split_to(size as usize);
        batch.advance(4); // partition leader epoch
        if batch.get_u8() != 2 {
            return Err("Kafka 消息格式版本过旧，无法预览。".into());
        }
        let crc = batch.get_u32();
        if crc32c::crc32c(&batch) != crc {
            return Err("Kafka 消息校验失败。".into());
        }
        let flags = batch.get_i16();
        let last = base
            .checked_add(i64::from(batch.get_i32()))
            .ok_or(INVALID)?;
        if last < base {
            return Err(INVALID.into());
        }
        next = Some(last.saturating_add(1));
        let start = batch.get_i64();
        let max = batch.get_i64();
        let producer = batch.get_i64();
        batch.advance(6); // producer epoch + base sequence
        let count = usize::try_from(batch.get_i32()).map_err(|_| INVALID)?;
        while transactions
            .peek()
            .is_some_and(|tx| tx.first_offset <= last)
        {
            hidden.insert(transactions.next().unwrap().producer_id.0);
        }
        if flags & 0x20 != 0 {
            hidden.remove(&producer);
            continue;
        }
        if flags & 0x10 != 0 && hidden.contains(&producer) {
            continue;
        }
        let mut records = decompress(batch, flags & 7)?;
        for _ in 0..count {
            let row = message(&mut records, base, start, (flags & 8 != 0).then_some(max))?;
            if !visit(row)? {
                return Ok(next);
            }
        }
        if !records.is_empty() {
            return Err(INVALID.into());
        }
    }
    Ok(next)
}
