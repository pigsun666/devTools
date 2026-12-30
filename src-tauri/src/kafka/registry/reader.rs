//! Schema compilation and message decoding without access to local .proto files.
use super::Document;
use apache_avro::{from_avro_datum_schemata, Schema};
use base64::{
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
    Engine,
};
use prost::Message;
use prost_reflect::{DynamicMessage, FileDescriptor, SerializeOptions};
use prost_types::FileDescriptorProto;
use protox::{
    file::{File, FileResolver, GoogleFileResolver},
    Compiler,
};
use serde_json::Value;
use std::{collections::HashMap, io};

const ROOT: &str = "__devtools_frame.proto";
const MAX_PREVIEW: usize = 4 * 1024 * 1024;

pub(super) enum Reader {
    Json,
    Avro(Box<(Schema, Vec<Schema>)>),
    Protobuf(FileDescriptor),
}

impl Reader {
    pub(super) fn compile(root: Document, mut deps: HashMap<String, Document>) -> Option<Self> {
        if root.kind.as_deref() == Some("PROTOBUF") {
            if deps.insert(ROOT.to_owned(), root).is_some() {
                return None;
            }
            let mut compiler = Compiler::with_file_resolver(RegistryFiles(deps));
            let pool = compiler.open_file(ROOT).ok()?.descriptor_pool();
            return Some(Self::Protobuf(pool.get_file_by_name(ROOT)?));
        }

        // The datum decoder resolves named references in dependency order.
        // Reject reference cycles instead of recursing into unbounded imports.
        let mut ordered = Vec::with_capacity(deps.len());
        while !deps.is_empty() {
            let name = deps
                .iter()
                .find(|(_, doc)| doc.references.iter().all(|r| !deps.contains_key(&r.name)))?
                .0
                .clone();
            ordered.push(deps.remove(&name)?.schema);
        }
        apache_avro::util::max_allocation_bytes(MAX_PREVIEW);
        let (schema, refs) = Schema::parse_str_with_list(&root.schema, ordered).ok()?;
        Some(Self::Avro(Box::new((schema, refs))))
    }

    pub(super) fn decode(&self, mut data: &[u8]) -> Option<(&'static str, String)> {
        let mut out = Preview(Vec::new());
        let mut serializer = serde_json::Serializer::pretty(&mut out);
        let format = match self {
            Self::Json => {
                let val: Value = serde_json::from_slice(data).ok()?;
                serde::Serialize::serialize(&val, &mut serializer).ok()?;
                "json"
            }
            Self::Avro(pair) => {
                let (schema, refs) = pair.as_ref();
                let all = refs.iter().chain(std::iter::once(schema)).collect();
                let mut frame = AvroFrame(data);
                let value = from_avro_datum_schemata(schema, all, &mut frame, None).ok()?;
                if !frame.0.is_empty() {
                    return None;
                }
                let json = Value::try_from(value).ok()?;
                serde::Serialize::serialize(&json, &mut serializer).ok()?;
                "avro"
            }
            Self::Protobuf(file) => {
                // The optimized zero path means the first top-level message.
                // All other paths begin with a zig-zag count, then indexes.
                let count = index(&mut data)?;
                if count > 32 {
                    return None;
                }
                let first = if count == 0 { 0 } else { index(&mut data)? };
                let mut desc = file.messages().nth(first)?;
                for _ in 1..count {
                    let child = desc
                        .child_messages()
                        .filter(|m| !m.is_map_entry())
                        .nth(index(&mut data)?)?;
                    desc = child;
                }
                let msg = DynamicMessage::decode(desc, data).ok()?;
                msg.serialize_with_options(
                    &mut serializer,
                    &SerializeOptions::new().use_proto_field_name(true),
                )
                .ok()?;
                "protobuf"
            }
        };
        Some((format, String::from_utf8(out.0).ok()?))
    }
}

// Protobuf imports are resolved exclusively against Registry references and
// prost's embedded well-known descriptors. Never use Compiler::new(include_paths).
struct RegistryFiles(HashMap<String, Document>);

impl FileResolver for RegistryFiles {
    fn open_file(&self, name: &str) -> Result<File, protox::Error> {
        let Some(doc) = self.0.get(name) else {
            return GoogleFileResolver::new().open_file(name);
        };
        let schema = doc.schema.trim();
        if schema.contains(['{', '}', ';']) {
            return File::from_source(name, schema);
        }
        let mut descriptor = STANDARD
            .decode(schema)
            .or_else(|_| STANDARD_NO_PAD.decode(schema))
            .ok()
            .and_then(|bytes| FileDescriptorProto::decode(&*bytes).ok())
            .ok_or_else(|| protox::Error::file_not_found(name))?;
        descriptor.name = Some(name.to_owned());
        Ok(File::from_file_descriptor_proto(descriptor))
    }
}

fn index(data: &mut &[u8]) -> Option<usize> {
    let mut value = 0usize;
    for shift in (0..28).step_by(7) {
        let (&byte, rest) = data.split_first()?;
        *data = rest;
        value |= usize::from(byte & 0x7f) << shift;
        if byte < 128 {
            return (value & 1 == 0).then_some(value >> 1);
        }
    }
    None
}

// The Avro reader treats unexpected EOF as null for some scalar fields.
// Kafka frames are complete datums, so retain the raw bytes when truncated.
struct AvroFrame<'a>(&'a [u8]);
impl io::Read for AvroFrame<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.len() > self.0.len() {
            return Err(io::ErrorKind::InvalidData.into());
        }
        self.0.read(buf)
    }
}

// Limit pretty-printed output while it is being generated. Deeply nested
// messages can otherwise expand well beyond their original wire size.
struct Preview(Vec<u8>);
impl io::Write for Preview {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.0.len() + bytes.len() > MAX_PREVIEW {
            return Err(io::ErrorKind::InvalidData.into());
        }
        self.0.write(bytes)
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
