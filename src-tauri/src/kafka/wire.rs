//! Version-negotiated Kafka requests over the same verified transport as the other tools.
use crate::pg::{
    transport::{secure_stream, Stream},
    Result,
};
use bytes::{BufMut, Bytes, BytesMut};
use kafka_protocol::{
    error::ParseResponseErrorCode,
    messages::{
        api_versions_response::ApiVersion, ApiVersionsRequest, RequestHeader, ResponseHeader,
        SaslAuthenticateRequest, SaslHandshakeRequest,
    },
    protocol::{Decodable, Encodable, HeaderVersion, Request},
};
use rsasl::prelude::{Mechname, MessageSent, SASLClient, SASLConfig, State};
use serde_json::Value;
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    time::timeout,
};

#[derive(Clone, Hash, PartialEq, Eq)]
pub(super) struct Broker {
    host: String,
    port: u16,
}

impl Broker {
    pub(super) fn new(host: &str, port: i32) -> Result<Self> {
        if host.trim().is_empty() || !(1..=65535).contains(&port) {
            return Err("Kafka Broker 地址无效。".into());
        }
        Ok(Self {
            host: host.into(),
            port: port as u16,
        })
    }
}

pub(super) fn check(code: i16) -> Result<()> {
    match code.err() {
        Some(error) => Err(format!("Kafka 请求失败：{error:?} ({code})。")),
        None => Ok(()),
    }
}

struct Wire {
    stream: Stream,
    correlation: i32,
    versions: Vec<ApiVersion>,
}

impl Wire {
    async fn open(cfg: &Value, broker: &Broker) -> Result<Self> {
        let mut address = cfg.clone();
        address["host"] = broker.host.as_str().into();
        address["port"] = broker.port.into();
        let mut this = Self {
            stream: secure_stream(&address).await?,
            correlation: 0,
            versions: Vec::new(),
        };
        let versions = this.exchange(ApiVersionsRequest::default(), 0).await?;
        check(versions.error_code)?;
        this.versions = versions.api_keys;
        if let Some(mech) = cfg["kafkaMechanism"].as_str().filter(|s| !s.is_empty()) {
            this.authenticate(mech, cfg).await?;
        }
        Ok(this)
    }

    async fn authenticate(&mut self, mechanism: &str, cfg: &Value) -> Result<()> {
        let username = cfg["username"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("SASL 连接需要用户名。")?;
        let password = cfg["password"].as_str().unwrap_or_default();
        if !matches!(mechanism, "plain" | "scram-sha-256" | "scram-sha-512") {
            return Err("不支持该 Kafka SASL 认证方式。".into());
        }
        let mechanism = mechanism.to_ascii_uppercase();
        let handshake = SaslHandshakeRequest::default().with_mechanism(mechanism.clone().into());
        let response = self.request(handshake, 1, 1).await?;
        check(response.error_code)?;
        let auth_error = "Kafka SASL 认证失败，请检查认证方式、用户名与密码。";
        let config = SASLConfig::with_credentials(None, username.to_owned(), password.to_owned())
            .map_err(|_| auth_error)?;
        let name = Mechname::parse(mechanism.as_bytes()).map_err(|_| auth_error)?;
        let mut session = SASLClient::new(config)
            .start_suggested(&[name])
            .map_err(|_| auth_error)?;
        let mut challenge: Option<Bytes> = None;
        for _ in 0..6 {
            let mut out = Vec::new();
            let state = session
                .step(challenge.as_deref(), &mut out)
                .map_err(|_| auth_error)?;
            if matches!(state, State::Finished(MessageSent::No)) {
                return Ok(());
            }
            let request = SaslAuthenticateRequest::default().with_auth_bytes(out.into());
            let reply = self.request(request, 0, 2).await?;
            check(reply.error_code)?;
            if matches!(state, State::Finished(MessageSent::Yes)) {
                return Ok(());
            }
            challenge = Some(reply.auth_bytes);
        }
        Err(auth_error.into())
    }

    async fn request<R: Request>(&mut self, req: R, min: i16, max: i16) -> Result<R::Response> {
        let version = self
            .versions
            .iter()
            .find(|api| api.api_key == R::KEY)
            .and_then(|api| {
                let high = max.min(api.max_version).min(R::VERSIONS.max);
                (high >= min.max(api.min_version).max(R::VERSIONS.min)).then_some(high)
            })
            .ok_or_else(|| format!("Kafka Broker 不支持所需的 API 版本（{}）。", R::KEY))?;
        self.exchange(req, version).await
    }

    async fn exchange<R: Request>(&mut self, req: R, version: i16) -> Result<R::Response> {
        self.correlation = self.correlation.wrapping_add(1);
        let mut frame = BytesMut::new();
        frame.put_i32(0);
        let header = RequestHeader::default()
            .with_request_api_key(R::KEY)
            .with_request_api_version(version)
            .with_client_id(Some("devtools".into()))
            .with_correlation_id(self.correlation);
        header
            .encode(&mut frame, R::header_version(version))
            .and_then(|_| req.encode(&mut frame, version))
            .map_err(|e| format!("Kafka 请求编码失败：{e}"))?;
        let size = i32::try_from(frame.len() - 4).map_err(|_| "Kafka 请求过大。")?;
        frame[..4].copy_from_slice(&size.to_be_bytes());
        self.stream.write_all(&frame).await.map_err(io_error)?;
        self.stream.flush().await.map_err(io_error)?;
        let len = self.stream.read_i32().await.map_err(io_error)?;
        if !(4..=64 * 1024 * 1024).contains(&len) {
            return Err("Kafka 响应长度异常，请确认端口与 TLS 配置。".into());
        }
        let mut body = vec![0; len as usize];
        self.stream.read_exact(&mut body).await.map_err(io_error)?;
        let mut data = Bytes::from(body);
        let response = ResponseHeader::decode(&mut data, R::Response::header_version(version))
            .map_err(|_| "Kafka 响应头无效。")?;
        if response.correlation_id != self.correlation {
            return Err("Kafka 响应与请求不匹配。".into());
        }
        R::Response::decode(&mut data, version).map_err(|_| "无法解析 Kafka 响应。".into())
    }
}

fn io_error(error: std::io::Error) -> String {
    format!("Kafka 通信失败：{error}")
}

pub(super) struct Client {
    cfg: Value,
    pub(super) bootstrap: Broker,
    pub(super) timeout: Duration,
    idle: Mutex<Vec<(Broker, Instant, Wire)>>,
}

impl Client {
    pub(super) async fn connect(cfg: &Value) -> Result<Self> {
        let timeout_secs = cfg["kafkaTimeout"].as_u64().unwrap_or(30).clamp(5, 300);
        let duration = Duration::from_secs(timeout_secs);
        let bootstrap = Broker::new(
            cfg["host"].as_str().unwrap_or_default(),
            cfg["port"]
                .as_i64()
                .and_then(|p| p.try_into().ok())
                .unwrap_or_default(),
        )?;
        let conn = timeout(duration, Wire::open(cfg, &bootstrap))
            .await
            .map_err(|_| "连接 Kafka 超时。")??;
        Ok(Self {
            cfg: cfg.clone(),
            idle: Mutex::new(vec![(bootstrap.clone(), Instant::now(), conn)]),
            bootstrap,
            timeout: duration,
        })
    }

    // The future owns the stream while a request is in flight. Cancellation, a timeout or a
    // partial read drops it, so no later action can consume a previous action's response.
    pub(super) async fn call<R: Request>(
        &self,
        broker: &Broker,
        req: R,
        min: i16,
        max: i16,
    ) -> Result<R::Response> {
        timeout(self.timeout, async {
            let previous = {
                let mut idle = self.idle.lock().unwrap();
                idle.retain(|(_, used, _)| used.elapsed() < Duration::from_secs(120));
                idle.iter()
                    .rposition(|(peer, _, _)| peer == broker)
                    .map(|i| idle.swap_remove(i).2)
            };
            let mut socket = match previous {
                Some(conn) => conn,
                None => Wire::open(&self.cfg, broker).await?,
            };
            let result = socket.request(req, min, max).await?;
            let mut idle = self.idle.lock().unwrap();
            if idle.len() < 32 {
                idle.push((broker.clone(), Instant::now(), socket));
            }
            Ok(result)
        })
        .await
        .map_err(|_| "Kafka 请求超时。")?
    }
}
