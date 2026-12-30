//! Shared workbench boundary for Redis and Kafka. PostgreSQL retains its own
//! per-session transaction lock and protocol-level cancellation path.
use crate::{
    kafka::Kafka,
    pg::{self, Result},
    redis::Redis,
};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::sync::RwLock;

enum Driver {
    Redis(Box<Redis>),
    Kafka(Box<Kafka>),
}

pub struct Service {
    driver: Driver,
    read_only: RwLock<bool>,
}

pub fn validate(cfg: &Value) -> Result<()> {
    if cfg["tool"] == "postgres" {
        return pg::validate_profile(cfg);
    }
    pg::transport::validate_common(cfg)?;
    match cfg["tool"].as_str() {
        Some("redis") => crate::redis::validate(cfg),
        Some("kafka") => {
            if cfg["ssh"] == true {
                return Err("Kafka 暂不支持 SSH 隧道。".into());
            }
            if cfg
                .get("kafkaTimeout")
                .is_some_and(|v| !v.as_u64().is_some_and(|n| (5..=300).contains(&n)))
            {
                return Err("Kafka 超时时间应为 5 到 300 秒。".into());
            }
            match cfg["kafkaMechanism"].as_str().unwrap_or("") {
                "" => {}
                "plain" | "scram-sha-256" | "scram-sha-512" => {
                    if cfg["username"].as_str().is_none_or(str::is_empty) {
                        return Err("SASL 连接需要用户名。".into());
                    }
                }
                _ => return Err("不支持的 Kafka SASL 机制。".into()),
            }
            crate::kafka::registry::validate(cfg)
        }
        _ => Err("请选择支持的数据库工具。".into()),
    }
}

pub fn budget(cfg: &Value, base: u64) -> Duration {
    let seconds = if cfg["tool"] == "kafka" {
        base.max(cfg["kafkaTimeout"].as_u64().unwrap_or(30).clamp(5, 300) + 15)
    } else {
        base
    };
    Duration::from_secs(seconds)
}

impl Service {
    pub async fn connect(cfg: &Value) -> Result<Self> {
        validate(cfg)?;
        let driver = match cfg["tool"].as_str() {
            Some("redis") => Driver::Redis(Box::new(Redis::connect(cfg).await?)),
            Some("kafka") => Driver::Kafka(Box::new(Kafka::connect(cfg).await?)),
            _ => return Err("连接类型不匹配。".into()),
        };
        Ok(Self {
            driver,
            read_only: RwLock::new(cfg["environment"] == "production"),
        })
    }
    pub async fn set_read_only(&self, read_only: bool) {
        *self.read_only.write().await = read_only
    }
    pub async fn run(&self, action: &str, input: &Value) -> Result<Value> {
        let permission = self.read_only.read().await;
        let read_only = *permission;
        match &self.driver {
            Driver::Redis(driver) => driver.run(action, input, read_only).await,
            Driver::Kafka(driver) => driver.run(action, input, read_only).await,
        }
    }
}

// Keep the same defaults as shared/contracts.ts for old or partial profiles.
pub fn normalize(cfg: &mut Value) {
    if cfg["tool"] == "kafka" && cfg.get("kafkaTimeout").is_none() {
        cfg["kafkaTimeout"] = json!(30);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn modes_and_deadlines() {
        let mut cfg =
            json!({"tool":"kafka","host":"localhost","port":9092,"tls":false,"ssh":false});
        normalize(&mut cfg);
        assert_eq!(budget(&cfg, 16).as_secs(), 45);
        cfg["kafkaTimeout"] = json!(180);
        assert_eq!(budget(&cfg, 120).as_secs(), 195);
        assert!(validate(&cfg).is_ok());
        for (key, value) in [
            ("kafkaTimeout", json!(301)),
            ("kafkaMechanism", json!("plain")),
            ("ssh", json!(true)),
            ("registryUrl", json!("https://user:pass@localhost")),
        ] {
            let mut bad = cfg.clone();
            bad[key] = value;
            assert!(validate(&bad).is_err());
        }
        cfg["tool"] = json!("redis");
        cfg["database"] = json!("1");
        cfg["redisCluster"] = json!(true);
        assert_eq!(budget(&cfg, 20).as_secs(), 20);
        assert!(validate(&cfg).is_err());
    }
}
