//! A direct TCP stream or one SSH direct-tcpip channel. PostgreSQL negotiates
//! TLS on that stream, independently of the name/address of the SSH gateway.
mod errors;
mod ssh;
#[cfg(test)]
mod tests;
mod tls;

use super::{db_error, name, Result};
pub use errors::public_error;
use serde_json::Value;
use std::{
    io,
    pin::Pin,
    task::{ready, Context, Poll},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    net::TcpStream,
    time::timeout,
};
use tokio_postgres::{config::SslMode, tls::TlsConnect, CancelToken, Client, Config, Error, NoTls};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);

fn field<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}

fn hostname<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    let host = field(value, key).trim();
    if host.is_empty()
        || host.len() > 253
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:%-".contains(&b))
    {
        return Err(format!("无效的主机名或 IP 地址：{key}"));
    }
    Ok(host)
}

fn port(value: &Value, key: &str) -> Result<u16> {
    value[key]
        .as_u64()
        .and_then(|p| u16::try_from(p).ok())
        .filter(|p| *p > 0)
        .ok_or_else(|| format!("无效的端口号：{key}"))
}

pub fn validate_profile(value: &Value) -> Result<()> {
    if value["tool"] != "postgres" {
        return Err("请选择 PostgreSQL 连接。".into());
    }
    if name(value, "username")?.trim().is_empty() {
        return Err("请填写 PostgreSQL 用户名。".into());
    }
    if value["database"].as_str().is_some_and(|s| s.len() > 63) {
        return Err("无效的数据库名称。".into());
    }
    validate_common(value)
}

pub(crate) fn validate_common(value: &Value) -> Result<()> {
    if !value["tls"].is_boolean() || !value["ssh"].is_boolean() {
        return Err("无效的 TLS 或 SSH 设置。".into());
    }
    hostname(value, "host")?;
    port(value, "port")?;
    for key in [
        "username",
        "registryUsername",
        "registryPassword",
        "database",
        "password",
        "servername",
        "ca",
        "cert",
        "key",
        "keyPassphrase",
        "sshHost",
        "sshUsername",
        "sshPassword",
        "sshPrivateKey",
        "sshKeyPassphrase",
        "sshHostKey",
    ] {
        let Some(raw) = value.get(key) else { continue };
        let max = match key {
            "ca" | "cert" | "key" | "sshPrivateKey" => 512_000,

            _ => 10_000,
        };
        if !raw
            .as_str()
            .is_some_and(|s| s.len() <= max && !s.contains('\0'))
        {
            return Err(format!("无效的连接参数：{key}"));
        }
    }
    if !field(value, "servername").is_empty() {
        hostname(value, "servername")?;
    }
    if field(value, "cert").is_empty() != field(value, "key").is_empty() {
        return Err("请同时提供客户端证书和私钥。".into());
    }
    if value["ssh"] == true || !field(value, "sshHost").is_empty() {
        hostname(value, "sshHost")?;
    }
    if value["ssh"] == true || value.get("sshPort").is_some() {
        port(value, "sshPort")?;
    }
    if value["ssh"] == true {
        if field(value, "sshUsername").trim().is_empty() {
            return Err("请填写 SSH 用户名。".into());
        }
        ssh::fingerprint(value)?;
    }
    Ok(())
}

trait Socket: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Socket for T {}

pub(crate) struct Stream {
    socket: Box<dyn Socket>,
    wait_for_cancel: bool,
}

impl Stream {
    fn new(socket: impl Socket + 'static) -> Self {
        Self {
            socket: Box::new(socket),
            wait_for_cancel: false,
        }
    }
}

impl AsyncRead for Stream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.socket).poll_read(cx, buf)
    }
}

impl AsyncWrite for Stream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.socket).poll_write(cx, buf)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.socket).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if self.wait_for_cancel {
            // PostgreSQL closes the cancellation socket after handling the request.
            // Keep the channel alive until EOF: dropping SSH immediately after
            // flush can discard queued bytes before they reach the database.
            let mut scratch = [0u8; 4096];
            loop {
                let mut remaining = ReadBuf::new(&mut scratch);
                ready!(Pin::new(&mut self.socket).poll_read(cx, &mut remaining))?;
                if remaining.filled().is_empty() {
                    return Poll::Ready(Ok(()));
                }
            }
        }
        Pin::new(&mut self.socket).poll_shutdown(cx)
    }
}

async fn route(value: &Value) -> Result<Stream> {
    let host = hostname(value, "host")?;
    let port = port(value, "port")?;
    if value["ssh"] == true {
        return timeout(CONNECT_TIMEOUT, ssh::open(value, host.to_owned(), port))
            .await
            .map_err(|_| "连接 SSH 超时。")?;
    }
    let tool = match value["tool"].as_str() {
        Some("redis") => "Redis",
        Some("kafka") => "Kafka",
        _ => "PostgreSQL",
    };
    let timeout_secs = if tool == "Kafka" {
        Duration::from_secs(value["kafkaTimeout"].as_u64().unwrap_or(30).clamp(5, 300))
    } else {
        CONNECT_TIMEOUT
    };
    let stream = timeout(timeout_secs, TcpStream::connect((host.to_owned(), port)))
        .await
        .map_err(|_| format!("连接 {tool} 超时。"))?
        .map_err(|e| format!("无法连接 {tool}：{e}"))?;
    stream.set_nodelay(true).map_err(|e| e.to_string())?;
    socket2::SockRef::from(&stream)
        .set_keepalive(true)
        .map_err(|e| e.to_string())?;
    Ok(Stream::new(stream))
}

// PostgreSQL upgrades after SSLRequest. Redis and Kafka negotiate TLS immediately.
pub(crate) async fn secure_stream(cfg: &Value) -> Result<Stream> {
    let stream = route(cfg).await?;
    if cfg["tls"] != true {
        return Ok(stream);
    }
    let name = if field(cfg, "servername").is_empty() {
        hostname(cfg, "host")?
    } else {
        hostname(cfg, "servername")?
    };
    let ssl = tls::config(cfg)
        .await?
        .into_ssl(name)
        .map_err(|_| "无法配置 TLS 服务器名称。")?;
    let mut tls = tokio_openssl::SslStream::new(ssl, stream).map_err(|_| "无法初始化 TLS。")?;
    Pin::new(&mut tls)
        .connect()
        .await
        .map_err(|e| format!("TLS 连接失败，请确认 CA 证书与服务器名称。{e}"))?;
    Ok(Stream::new(tls))
}

async fn start<T>(config: &Config, stream: Stream, tls: T) -> std::result::Result<Client, Error>
where
    T: TlsConnect<Stream>,
    T::Stream: Send + 'static,
{
    let (client, connection) = config.connect_raw(stream, tls).await?;
    tokio::spawn(connection);
    Ok(client)
}

pub async fn connect(value: &Value, database: Option<&str>) -> Result<Client> {
    validate_profile(value)?;
    let selected = database
        .filter(|s| !s.is_empty())
        .or_else(|| value["database"].as_str().filter(|s| !s.is_empty()));
    if selected.is_some_and(|s| s.len() > 63 || s.contains('\0')) {
        return Err("无效的数据库名称。".into());
    }
    let mut config = Config::new();
    config
        .user(field(value, "username"))
        .password(field(value, "password"))
        .application_name("DevTools Workbench")
        .ssl_mode(if value["tls"] == true {
            SslMode::Require
        } else {
            SslMode::Disable
        });
    let mut db = selected.unwrap_or("postgres");
    loop {
        config.dbname(db);
        let tls = tls::connector(value).await?;
        let stream = route(value).await?;
        let result = timeout(CONNECT_TIMEOUT, async {
            match tls {
                Some(tls) => start(&config, stream, tls).await,
                None => start(&config, stream, NoTls).await,
            }
        })
        .await
        .map_err(|_| "连接 PostgreSQL 超时。")?;
        match result {
            Err(e)
                if selected.is_none()
                    && db == "postgres"
                    && matches!(e.code().map(|c| c.code()), Some("3D000" | "42501")) =>
            {
                db = "template1";
            }
            result => return result.map_err(db_error),
        }
    }
}

/// CancelRequest carries the server-issued backend key, including a proxy's
/// virtual key. Never issue pg_cancel_backend with a cached physical PID.
pub async fn cancel(value: &Value, token: CancelToken) -> Result<()> {
    validate_profile(value)?;
    timeout(Duration::from_secs(5), async {
        let tls = tls::connector(value).await?;
        let mut stream = route(value).await?;
        stream.wait_for_cancel = true;
        match tls {
            Some(tls) => token.cancel_query_raw(stream, tls).await,
            None => token.cancel_query_raw(stream, NoTls).await,
        }
        .map_err(db_error)
    })
    .await
    .map_err(|_| "取消 PostgreSQL 操作超时。")?
}
