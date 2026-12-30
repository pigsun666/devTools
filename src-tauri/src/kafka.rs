//! Native Kafka workspace. Browsing reads bounded snapshots directly from partition leaders.
//! It never joins a group and never commits an offset.
mod admin;
mod messages;
mod records;
pub(crate) mod registry;
#[cfg(test)]
mod tests;
mod wire;

use crate::pg::Result;
use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{stream, StreamExt, TryStreamExt};
use kafka_protocol::messages::{
    list_offsets_request::{ListOffsetsPartition, ListOffsetsTopic},
    metadata_request::MetadataRequestTopic,
    offset_fetch_request::OffsetFetchRequestTopic,
    FindCoordinatorRequest, GroupId, ListGroupsRequest, ListOffsetsRequest, MetadataRequest,
    MetadataResponse, OffsetFetchRequest, TopicName,
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    fmt::Write,
};
use wire::{check, Broker, Client};

pub struct Kafka {
    client: Client,
    registry: registry::Registry,
}

type Leaders = BTreeMap<i32, Broker>;
type Offsets = BTreeMap<i32, i64>;

fn name<'a>(value: &'a Value, field: &str) -> Result<&'a str> {
    value
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.encode_utf16().count() <= 255)
        .ok_or_else(|| format!("请选择有效的 {field}。"))
}

fn topic_id(topic: &str) -> TopicName {
    TopicName(topic.to_owned().into())
}

pub(super) fn raw_value(bytes: &[u8]) -> Value {
    let base64 = STANDARD.encode(bytes);
    if let Ok(text) = std::str::from_utf8(bytes) {
        if !bytes.contains(&0) {
            let format = if text.trim_start().starts_with(['[', '{'])
                && serde_json::from_str::<Value>(text).is_ok()
            {
                "json"
            } else {
                "text"
            };
            return json!({"base64":base64,"text":text,"format":format});
        }
    }
    let mut hex = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        write!(&mut hex, "{byte:02x}").unwrap();
    }
    json!({"base64":base64,"text":hex,"format":"hex"})
}

impl Kafka {
    pub async fn connect(cfg: &Value) -> Result<Self> {
        let registry = registry::Registry::new(cfg)?;
        let client = Client::connect(cfg).await?;
        Ok(Self { client, registry })
    }

    pub async fn run(&self, action: &str, input: &Value, read_only: bool) -> Result<Value> {
        match action {
            "topics" => self.topics().await,
            "groups" => self.groups().await,
            "lag" => {
                self.lag(
                    name(&input["topic"], "Topic")?,
                    name(&input["group"], "Consumer Group")?,
                )
                .await
            }
            "messages" => self.browse(input).await,
            "send" | "createTopic" | "alterTopicConfig" | "resetOffsets" if read_only => {
                Err("当前连接处于只读模式。".into())
            }
            "createTopic" => self.create_topic(input).await,
            "topicConfig" => self.topic_config(name(&input["topic"], "Topic")?).await,
            "alterTopicConfig" => self.alter_topic_config(input).await,
            "groupDetail" => {
                self.group_detail(name(&input["group"], "Consumer Group")?)
                    .await
            }
            "resetOffsets" => self.reset_offsets(input).await,
            "send" => self.send(input).await,
            _ => Err("未知 Kafka 操作。".into()),
        }
    }

    async fn metadata(
        &self,
        topics: Option<Vec<MetadataRequestTopic>>,
    ) -> Result<MetadataResponse> {
        let req = MetadataRequest::default()
            .with_topics(topics)
            .with_allow_auto_topic_creation(false);
        let reply = self.client.call(&self.client.bootstrap, req, 4, 12).await?;
        check(reply.error_code)?;
        Ok(reply)
    }

    async fn topics(&self) -> Result<Value> {
        let metadata = self.metadata(None).await?;
        let mut rows = Vec::new();
        for topic in metadata.topics {
            check(topic.error_code)?;
            let name = topic.name.ok_or("Kafka Topic 缺少名称。")?;
            let partitions = topic
                .partitions
                .iter()
                .map(|p| {
                    json!({
                        "id": p.partition_index, "leader": p.leader_id.0,
                        "replicas": p.replica_nodes.iter().map(|id|id.0).collect::<Vec<_>>(),
                        "isr": p.isr_nodes.iter().map(|id|id.0).collect::<Vec<_>>(),
                    })
                })
                .collect::<Vec<_>>();
            rows.push(json!({"name":name.0.as_str(),"partitions":partitions}));
        }
        Ok(Value::Array(rows))
    }

    async fn leaders(&self, topic: &str) -> Result<Leaders> {
        let req = MetadataRequestTopic::default().with_name(Some(topic_id(topic)));
        let metadata = self.metadata(Some(vec![req])).await?;
        let data = metadata.topics.first().ok_or("未找到指定 Topic。")?;
        check(data.error_code)?;
        let mut leaders = BTreeMap::new();
        for p in &data.partitions {
            check(p.error_code)?;
            let peer = metadata
                .brokers
                .iter()
                .find(|b| b.node_id == p.leader_id)
                .ok_or("Kafka 分区暂时没有可用的 Leader。")?;
            leaders.insert(p.partition_index, Broker::new(&peer.host, peer.port)?);
        }
        if leaders.is_empty() {
            return Err("Topic 没有可用分区。".into());
        }
        Ok(leaders)
    }

    async fn groups(&self) -> Result<Value> {
        let brokers = self.metadata(Some(Vec::new())).await?.brokers;
        let groups = stream::iter(brokers)
            .map(|b| async move {
                let peer = Broker::new(&b.host, b.port)?;
                let reply = self
                    .client
                    .call(&peer, ListGroupsRequest::default(), 0, 4)
                    .await?;
                check(reply.error_code)?;
                Ok::<_, String>(reply.groups)
            })
            .buffer_unordered(8)
            .try_collect::<Vec<_>>()
            .await?;
        let mut rows = BTreeMap::new();
        for g in groups.into_iter().flatten() {
            let id = g.group_id.0.as_str();
            if !id.starts_with("devtools-browse-") {
                rows.insert(
                    id.to_owned(),
                    json!({"id":id,"protocolType":g.protocol_type.as_str()}),
                );
            }
        }
        Ok(Value::Array(rows.into_values().collect()))
    }

    async fn offsets(
        &self,
        peer: &Broker,
        topic: &str,
        ids: &[i32],
        timestamp: i64,
    ) -> Result<Offsets> {
        let parts = ids
            .iter()
            .map(|id| {
                ListOffsetsPartition::default()
                    .with_partition_index(*id)
                    .with_timestamp(timestamp)
            })
            .collect();
        let req = ListOffsetsRequest::default()
            .with_replica_id((-1).into())
            .with_topics(vec![ListOffsetsTopic::default()
                .with_name(topic_id(topic))
                .with_partitions(parts)]);
        let response = self.client.call(peer, req, 1, 7).await?;
        let mut offsets = Offsets::new();
        for p in response.topics.into_iter().flat_map(|t| t.partitions) {
            check(p.error_code)?;
            offsets.insert(p.partition_index, p.offset);
        }
        if !ids.iter().all(|id| offsets.contains_key(id)) {
            return Err("Kafka 未返回指定分区的 Offset。".into());
        }
        Ok(offsets)
    }

    // One ListOffsets request per leader, even when refreshing hundreds of partitions.
    async fn partition_offsets(
        &self,
        leaders: &Leaders,
        topic: &str,
        timestamp: i64,
    ) -> Result<Offsets> {
        let mut by_leader = HashMap::<Broker, Vec<i32>>::new();
        for (&id, peer) in leaders {
            by_leader.entry(peer.clone()).or_default().push(id);
        }
        let results = stream::iter(by_leader)
            .map(|(peer, ids)| async move { self.offsets(&peer, topic, &ids, timestamp).await })
            .buffer_unordered(8)
            .try_collect::<Vec<_>>()
            .await?;
        Ok(results.into_iter().flatten().collect())
    }

    async fn coordinator(&self, group: &str) -> Result<Broker> {
        let find = FindCoordinatorRequest::default()
            .with_key(group.to_owned().into())
            .with_key_type(0);
        let coord = self.client.call(&self.client.bootstrap, find, 0, 3).await?;
        check(coord.error_code)?;
        Broker::new(&coord.host, coord.port)
    }

    async fn committed(&self, topic: &str, group: &str, ids: Vec<i32>) -> Result<Offsets> {
        let peer = self.coordinator(group).await?;
        let parts = OffsetFetchRequestTopic::default()
            .with_name(topic_id(topic))
            .with_partition_indexes(ids);
        let req = OffsetFetchRequest::default()
            .with_group_id(GroupId(group.to_owned().into()))
            .with_topics(Some(vec![parts]));
        let reply = self.client.call(&peer, req, 1, 7).await?;
        check(reply.error_code)?;
        let mut offsets = Offsets::new();
        for p in reply.topics.into_iter().flat_map(|t| t.partitions) {
            check(p.error_code)?;
            if p.committed_offset >= 0 {
                offsets.insert(p.partition_index, p.committed_offset);
            }
        }
        Ok(offsets)
    }

    async fn lag(&self, topic: &str, group: &str) -> Result<Value> {
        let leaders = self.leaders(topic).await?;
        let (latest, committed) = tokio::try_join!(
            self.partition_offsets(&leaders, topic, -1),
            self.committed(topic, group, leaders.keys().copied().collect())
        )?;
        Ok(Value::Array(
            latest
                .into_iter()
                .map(|(id, high)| {
                    let pos = committed.get(&id);
                    json!({
                        "partition":id,"latest":high.to_string(),
                        "committed":pos.map(i64::to_string),
                        "lag":pos.map(|offset|(high-offset).max(0).to_string())
                    })
                })
                .collect(),
        ))
    }
}
