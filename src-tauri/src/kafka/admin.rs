use super::{
    messages::{select, Start},
    name, topic_id,
    wire::{check, Broker},
    Kafka, Leaders, Offsets,
};
use crate::pg::Result;
use bytes::{Buf, Bytes};
use kafka_protocol::{
    messages::{
        create_topics_request::{CreatableTopic, CreatableTopicConfig},
        describe_configs_request::DescribeConfigsResource,
        describe_groups_response::DescribedGroup,
        incremental_alter_configs_request::{AlterConfigsResource, AlterableConfig},
        offset_commit_request::{OffsetCommitRequestPartition, OffsetCommitRequestTopic},
        ConsumerProtocolAssignment, CreateTopicsRequest, DescribeConfigsRequest,
        DescribeGroupsRequest, GroupId, IncrementalAlterConfigsRequest, OffsetCommitRequest,
    },
    protocol::{Decodable, StrBytes},
};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::time::{sleep, timeout};

const TOPIC_RESOURCE: i8 = 2;
const TOPIC_OVERRIDE: i8 = 1;
const BAD_CONFIG: &str = "Topic 配置应为文本键值对，恢复默认值请使用 null。";

fn configs(input: &Value, create: bool) -> Result<Vec<(StrBytes, Option<StrBytes>)>> {
    if create && input.get("configs").is_none() {
        return Ok(Vec::new());
    }
    let fields = input["configs"].as_object().ok_or(BAD_CONFIG)?;
    if fields.len() > 256 || (!create && fields.is_empty()) {
        return Err("请提供 1 至 256 个配置项。".into());
    }
    fields
        .iter()
        .map(|(field, value)| {
            if field.is_empty() || field.len() > 255 || field.chars().any(char::is_whitespace) {
                return Err(BAD_CONFIG.into());
            }
            let value = if !create && value.is_null() {
                None
            } else {
                Some(
                    value
                        .as_str()
                        .filter(|s| s.len() <= 32767)
                        .ok_or(BAD_CONFIG)?
                        .to_owned()
                        .into(),
                )
            };
            Ok((field.clone().into(), value))
        })
        .collect()
}

fn assignments(mut bytes: Bytes) -> Vec<Value> {
    if bytes.len() < 2 {
        return Vec::new();
    }
    let version = bytes.get_i16();
    let Ok(data) = ConsumerProtocolAssignment::decode(&mut bytes, version) else {
        return Vec::new();
    };
    data.assigned_partitions
        .into_iter()
        .map(|p| json!({"topic":p.topic.0.as_str(),"partitions":p.partitions}))
        .collect()
}

impl Kafka {
    pub(super) async fn create_topic(&self, input: &Value) -> Result<Value> {
        let topic = name(&input["topic"], "Topic")?;
        if topic.len() > 249
            || matches!(topic, "." | "..")
            || !topic
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
        {
            return Err(
                "Topic 名称仅支持英文字母、数字、点、下划线和连字符，最多 249 字符。".into(),
            );
        }
        let partitions = input["partitions"]
            .as_i64()
            .filter(|n| (1..=10000).contains(n))
            .ok_or("分区数必须为 1 到 10000 的整数。")?;
        let replication = input["replicationFactor"]
            .as_i64()
            .filter(|n| (1..=32767).contains(n))
            .ok_or("副本数必须为正整数。")?;
        let entries = configs(input, true)?
            .into_iter()
            .map(|(k, v)| CreatableTopicConfig::default().with_name(k).with_value(v))
            .collect();
        let data = CreatableTopic::default()
            .with_name(topic_id(topic))
            .with_num_partitions(partitions as i32)
            .with_replication_factor(replication as i16)
            .with_configs(entries);
        let req = CreateTopicsRequest::default()
            .with_topics(vec![data])
            .with_timeout_ms(self.client.timeout.as_millis() as i32);
        let metadata = self.metadata(Some(Vec::new())).await?;
        let host = metadata
            .brokers
            .iter()
            .find(|b| b.node_id == metadata.controller_id)
            .ok_or("未找到 Kafka Controller。")?;
        let peer = Broker::new(&host.host, host.port)?;
        let reply = self.client.call(&peer, req, 0, 7).await?;
        let result = reply
            .topics
            .iter()
            .find(|t| t.name.0.as_str() == topic)
            .ok_or("Kafka 未确认创建 Topic。")?;
        check(result.error_code)?;
        // KRaft may acknowledge a mutation before the bootstrap broker sees it.
        // Briefly wait for the immediate UI refresh, without retrying a write.
        let _ = timeout(Duration::from_secs(2), async {
            for delay in [0, 25, 50, 100, 200, 400, 800] {
                sleep(Duration::from_millis(delay)).await;
                if self.leaders(topic).await.is_ok() {
                    break;
                }
            }
        })
        .await;
        Ok(json!({"ok":true}))
    }

    pub(super) async fn topic_config(&self, topic: &str) -> Result<Value> {
        let resource = DescribeConfigsResource::default()
            .with_resource_type(TOPIC_RESOURCE)
            .with_resource_name(topic.to_owned().into())
            .with_configuration_keys(None);
        let req = DescribeConfigsRequest::default().with_resources(vec![resource]);
        let reply = self.client.call(&self.client.bootstrap, req, 1, 4).await?;
        let result = reply.results.first().ok_or("Kafka 未返回 Topic 配置。")?;
        check(result.error_code)?;
        Ok(Value::Array(result.configs.iter().map(|entry|json!({
            "name":entry.name.as_str(),
            "value":if entry.is_sensitive {None} else {entry.value.as_ref().map(StrBytes::as_str)},
            "readOnly":entry.read_only,"sensitive":entry.is_sensitive,"isDefault":entry.config_source!=TOPIC_OVERRIDE,
        })).collect()))
    }

    pub(super) async fn alter_topic_config(&self, input: &Value) -> Result<Value> {
        let topic = name(&input["topic"], "Topic")?;
        let entries = configs(input, false)?
            .into_iter()
            .map(|(k, v)| {
                AlterableConfig::default()
                    .with_name(k)
                    .with_config_operation(i8::from(v.is_none()))
                    .with_value(v)
            })
            .collect();
        let resource = AlterConfigsResource::default()
            .with_resource_type(TOPIC_RESOURCE)
            .with_resource_name(topic.to_owned().into())
            .with_configs(entries);
        // Only set/delete the requested keys. Full AlterConfigs would remove unrelated overrides.
        let req = IncrementalAlterConfigsRequest::default().with_resources(vec![resource]);
        let reply = self.client.call(&self.client.bootstrap, req, 0, 1).await?;
        check(
            reply
                .responses
                .first()
                .ok_or("Kafka 未确认配置变更。")?
                .error_code,
        )?;
        let _ = timeout(Duration::from_secs(2), async {
            for delay in [0, 25, 50, 100, 200, 400, 800] {
                sleep(Duration::from_millis(delay)).await;
                let Ok(Value::Array(actual)) = self.topic_config(topic).await else {
                    break;
                };
                if input["configs"]
                    .as_object()
                    .unwrap()
                    .iter()
                    .all(|(name, value)| {
                        actual.iter().any(|c| {
                            c["name"] == *name
                                && (if value.is_null() {
                                    c["isDefault"] == true
                                } else {
                                    c["value"] == *value || c["sensitive"] == true
                                })
                        })
                    })
                {
                    break;
                }
            }
        })
        .await;
        Ok(json!({"ok":true}))
    }

    async fn describe_group(&self, group: &str) -> Result<(Broker, DescribedGroup)> {
        let peer = self.coordinator(group).await?;
        let req =
            DescribeGroupsRequest::default().with_groups(vec![GroupId(group.to_owned().into())]);
        let reply = self.client.call(&peer, req, 0, 5).await?;
        let data = reply
            .groups
            .into_iter()
            .find(|g| g.group_id.0.as_str() == group)
            .ok_or("找不到该消费组。")?;
        check(data.error_code)?;
        Ok((peer, data))
    }

    pub(super) async fn group_detail(&self, group: &str) -> Result<Value> {
        let (_, data) = self.describe_group(group).await?;
        let members=data.members.into_iter().map(|m|{
            let assigned=if data.protocol_type.as_str()=="consumer"{assignments(m.member_assignment)}else{Vec::new()};
            json!({"id":m.member_id.as_str(),"clientId":m.client_id.as_str(),"clientHost":m.client_host.as_str(),"assignments":assigned})
        }).collect::<Vec<_>>();
        Ok(
            json!({"id":group,"state":data.group_state.as_str(),"protocolType":data.protocol_type.as_str(),"protocol":data.protocol_data.as_str(),"members":members}),
        )
    }

    async fn reset_positions(
        &self,
        leaders: &Leaders,
        topic: &str,
        start: Start,
    ) -> Result<Offsets> {
        match start {
            Start::Earliest => self.partition_offsets(leaders, topic, -2).await,
            Start::Latest => self.partition_offsets(leaders, topic, -1).await,
            Start::Timestamp(t) => {
                let mut offsets = self.partition_offsets(leaders, topic, t).await?;
                if offsets.values().any(|v| *v < 0) {
                    let latest = self.partition_offsets(leaders, topic, -1).await?;
                    for (&id, v) in &mut offsets {
                        if *v < 0 {
                            *v = latest[&id];
                        }
                    }
                }
                Ok(offsets)
            }
            Start::Offset(offset) => {
                let (low, high) = tokio::try_join!(
                    self.partition_offsets(leaders, topic, -2),
                    self.partition_offsets(leaders, topic, -1)
                )?;
                leaders
                    .keys()
                    .copied()
                    .map(|id| {
                        if !(low[&id]..=high[&id]).contains(&offset) {
                            return Err(format!(
                                "分区 {id} 的 Offset 超出允许范围 {} 至 {}。",
                                low[&id], high[&id]
                            ));
                        }
                        Ok((id, offset))
                    })
                    .collect()
            }
        }
    }

    pub(super) async fn reset_offsets(&self, input: &Value) -> Result<Value> {
        let topic = name(&input["topic"], "Topic")?;
        let group = name(&input["group"], "Consumer Group")?;
        let start = Start::parse(input)?;
        let mut leaders = self.leaders(topic).await?;
        select(&mut leaders, input)?;
        let offsets = self.reset_positions(&leaders, topic, start).await?;
        if offsets.values().any(|v| *v < 0) {
            return Err("无法确定重置位置。".into());
        }
        let parts = offsets
            .iter()
            .map(|(&id, &offset)| {
                OffsetCommitRequestPartition::default()
                    .with_partition_index(id)
                    .with_committed_offset(offset)
            })
            .collect();
        // An unmanaged commit (-1, empty member ID) is also rejected by the coordinator
        // if a group becomes active between our state check and the commit.
        let data = OffsetCommitRequestTopic::default()
            .with_name(topic_id(topic))
            .with_partitions(parts);
        let req = OffsetCommitRequest::default()
            .with_group_id(GroupId(group.to_owned().into()))
            .with_generation_id_or_member_epoch(-1)
            .with_topics(vec![data]);
        let (peer, detail) = self.describe_group(group).await?;
        if detail.group_state.as_str() != "Empty" || !detail.members.is_empty() {
            return Err("只允许重置无活跃成员、状态为 Empty 的消费组。".into());
        }
        let reply = self.client.call(&peer, req, 2, 9).await?;
        let result = reply
            .topics
            .iter()
            .find(|t| t.name.0.as_str() == topic)
            .ok_or("Kafka 未确认 Offset 重置，请刷新核对。")?;
        for id in offsets.keys() {
            let part = result
                .partitions
                .iter()
                .find(|p| p.partition_index == *id)
                .ok_or("Kafka 未确认全部分区，请刷新核对。")?;
            check(part.error_code)
                .map_err(|e| format!("分区 {id} 重置失败，请刷新核对其他分区。{e}"))?;
        }
        Ok(Value::Array(offsets.into_iter().map(|(partition,offset)|json!({"partition":partition,"offset":offset.to_string()})).collect()))
    }
}
