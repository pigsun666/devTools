//! Keep release selection, signed bytes and the install path in Rust. The renderer
//! can only confirm the version it was shown, never supply a URL, path or bytes.
use crate::pg::Result;
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{Client, StatusCode};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager, WebviewWindow};
use tauri_plugin_updater::{Update, Updater, UpdaterExt};
use tokio::sync::{Mutex, RwLock};

#[derive(Default)]
pub struct Maintenance {
    pub gate: RwLock<()>,
    candidate: Mutex<Option<Candidate>>,
}

struct Candidate {
    update: Update,
    verified: Option<Vec<u8>>,
}

const BUSY: &str = "正在处理更新，请稍后再试。";
const STALE: &str = "更新状态已变化，请重新检查。";
const INVALID: &str = "更新清单无效或缺少当前平台的安装包。";
const RELEASES: &str = "https://github.com/pigsun666/devTools/releases";

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
enum Channel {
    Stable,
    Preview,
}

impl Channel {
    fn for_app(identifier: &str) -> Result<Self> {
        match identifier {
            "dev.devtools.workbench" => Ok(Self::Stable),
            "dev.devtools.workbench.pgprototype" => Ok(Self::Preview),
            _ => Err("无法识别当前应用的更新通道。".into()),
        }
    }
    fn endpoint(self) -> String {
        match self {
            Self::Stable => format!("{RELEASES}/latest/download/latest.json"),
            Self::Preview => format!("{RELEASES}/download/tauri-preview/latest.json"),
        }
    }
    fn asset(self, version: &str, suffix: &str) -> String {
        let tag = match self {
            Self::Stable => format!("v{version}"),
            Self::Preview => "tauri-preview".into(),
        };
        format!("{RELEASES}/download/{tag}/DevTools-{version}-{suffix}")
    }
}
const MANIFEST_LIMIT: usize = 256 * 1024;
const PACKAGE_LIMIT: usize = 128 * 1024 * 1024;

pub fn info(window: &WebviewWindow) -> Value {
    let config = window.config();
    json!({"version":window.package_info().version.to_string(), "arch":std::env::consts::ARCH,
        "productName": config.product_name, "preview": Channel::for_app(&config.identifier) == Ok(Channel::Preview)})
}

fn client(timeout: u64) -> Result<Client> {
    Client::builder()
        .user_agent("DevTools-Workbench-Updater")
        .https_only(true)
        .timeout(Duration::from_secs(timeout))
        .build()
        .map_err(|_| "无法初始化更新服务。".into())
}

async fn read_body(
    mut response: reqwest::Response,
    limit: usize,
    mut progress: impl FnMut(usize, Option<u64>),
) -> Result<Vec<u8>> {
    let total = response.content_length();
    let mut bytes = Vec::new();
    let mut last = Instant::now();
    while let Some(chunk) = response.chunk().await.map_err(|_| "下载中断，请重试。")? {
        if chunk.len() > limit - bytes.len() {
            return Err("更新文件超过大小限制。".into());
        }
        bytes.extend_from_slice(&chunk);
        if last.elapsed() >= Duration::from_millis(100) {
            progress(bytes.len(), total);
            last = Instant::now();
        }
    }
    progress(bytes.len(), total);
    Ok(bytes)
}

fn select(updater: &Updater, channel: Channel, manifest: Value) -> Result<Option<Update>> {
    let Some(update) = updater.restore_update(manifest).map_err(|_| INVALID)? else {
        return Ok(None);
    };
    let suffix = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => "windows-x86_64-setup.exe",
        ("macos", "x86_64") => "darwin-x86_64.app.tar.gz",
        ("macos", "aarch64") => "darwin-aarch64.app.tar.gz",
        _ => return Err("此平台暂不支持在线更新。".into()),
    };
    if update.download_url.as_str() != channel.asset(&update.version, suffix)
        || update.signature.trim().is_empty()
    {
        return Err(INVALID.into());
    }
    Ok(Some(update))
}

fn candidate<'a>(
    slot: &'a mut Option<Candidate>,
    version: Option<&Value>,
) -> Result<&'a mut Candidate> {
    slot.as_mut()
        .filter(|item| Some(item.update.version.as_str()) == version.and_then(Value::as_str))
        .ok_or_else(|| STALE.into())
}

// In addition to the plugin's version check, bind the authenticated filename
// to the platform. The two macOS archives have the same version and key.
fn verify_package(update: &Update, bytes: &[u8]) -> Result<()> {
    let invalid = "更新包签名、平台或版本校验失败，已阻止安装。";
    update.verify(bytes).map_err(|_| invalid)?;
    let decoded = STANDARD.decode(&update.signature).map_err(|_| invalid)?;
    let signature =
        minisign_verify::Signature::decode(std::str::from_utf8(&decoded).map_err(|_| invalid)?)
            .map_err(|_| invalid)?;
    let file = update
        .download_url
        .path()
        .rsplit('/')
        .next()
        .ok_or(invalid)?;
    if !signature
        .trusted_comment()
        .split('\t')
        .any(|field| field.strip_prefix("file:") == Some(file))
    {
        return Err(invalid.into());
    }
    Ok(())
}

impl Maintenance {
    pub async fn check(&self, window: &WebviewWindow) -> Result<Value> {
        let mut slot = self.candidate.try_lock().map_err(|_| BUSY)?;
        *slot = None;
        let channel = Channel::for_app(&window.config().identifier)?;
        let endpoint = window
            .config()
            .plugins
            .0
            .get("updater")
            .and_then(|v| v["endpoints"][0].as_str())
            .filter(|s| *s == channel.endpoint())
            .ok_or(INVALID)?;
        let response = client(15)?
            .get(endpoint)
            .send()
            .await
            .map_err(|_| "无法连接 GitHub 更新服务，请检查网络后重试。")?;
        match response.status() {
            StatusCode::NOT_FOUND => return Ok(json!({"state":"unpublished"})),
            StatusCode::NO_CONTENT => return Ok(json!({"state":"current"})),
            StatusCode::OK => (),
            status => return Err(format!("更新服务返回 {status}，请稍后重试。")),
        }
        let body = read_body(response, MANIFEST_LIMIT, |_, _| {}).await?;
        let manifest = serde_json::from_slice(&body).map_err(|_| INVALID)?;
        let updater = window.updater().map_err(|_| "无法初始化更新器。")?;
        let Some(update) = select(&updater, channel, manifest)? else {
            return Ok(json!({"state":"current"}));
        };
        let summary = json!({"state":"available","version":update.version,"notes":update.body});
        *slot = Some(Candidate {
            update,
            verified: None,
        });
        Ok(summary)
    }

    pub async fn download(&self, window: &WebviewWindow, version: Option<&Value>) -> Result<Value> {
        let mut slot = self.candidate.try_lock().map_err(|_| BUSY)?;
        let item = candidate(&mut slot, version)?;
        let response = client(180)?
            .get(item.update.download_url.clone())
            .send()
            .await
            .map_err(|_| "无法下载更新，请检查网络后重试。")?;
        if response.status() != StatusCode::OK {
            return Err(format!("下载更新失败（{}）。", response.status()));
        }
        let bytes = read_body(response, PACKAGE_LIMIT, |received, total| {
            let _ = window.emit(
                "updateProgress",
                json!({ "received":received, "total":total }),
            );
        })
        .await?;
        verify_package(&item.update, &bytes)?;
        item.verified = Some(bytes);
        Ok(Value::Null)
    }

    pub async fn install(&self, window: &WebviewWindow, version: Option<&Value>) -> Result<Value> {
        let mut slot = self.candidate.try_lock().map_err(|_| BUSY)?;
        let item = candidate(&mut slot, version)?;
        let bytes = item.verified.as_ref().ok_or("请先下载并验证更新。")?;
        // The macOS installer replaces the enclosing bundle. Never let a bare
        // cargo binary's parent directory become the replacement target.
        #[cfg(target_os = "macos")]
        {
            let exe = std::env::current_exe().map_err(|_| "无法定位应用。")?;
            let config = window.config();
            let product = config.product_name.as_deref().ok_or(INVALID)?;
            let binary = config.main_binary_name.as_deref().ok_or(INVALID)?;
            if !exe.ends_with(format!("{product}.app/Contents/MacOS/{binary}"))
                || exe.starts_with("/Volumes")
                || exe.to_string_lossy().contains("/AppTranslocation/")
            {
                return Err(format!(
                    "请将 {product}.app 拖入「应用程序」后打开，再安装更新。"
                ));
            }
        }
        // install verifies the bytes again. NSIS starts the new process on
        // Windows. On macOS the plugin swaps the bundle and we restart it.
        item.update
            .install(bytes)
            .map_err(|err| format!("安装失败，请检查安装位置及写入权限。{err}"))?;
        window.app_handle().restart()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::test::{mock_builder, mock_context, noop_assets, MockRuntime};

    fn app() -> tauri::App<MockRuntime> {
        let config: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let plugin = &config["plugins"]["updater"];
        assert_eq!(plugin["requireSignedVersion"], true);
        assert_eq!(plugin["endpoints"][0], Channel::Stable.endpoint());
        let mut context = mock_context(noop_assets());
        context
            .config_mut()
            .plugins
            .0
            .insert("updater".into(), plugin.clone());
        mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(context)
            .unwrap()
    }

    fn manifest(version: &str, signature: &str) -> Value {
        let mut platforms = json!({});
        for platform in ["darwin-aarch64", "darwin-x86_64", "windows-x86_64"] {
            let suffix = if platform.starts_with("windows") {
                "-setup.exe"
            } else {
                ".app.tar.gz"
            };
            platforms[platform] = json!({
                "url":Channel::Stable.asset(version, &format!("{platform}{suffix}")), "signature":signature
            });
        }
        json!({"version":version, "platforms":platforms})
    }

    #[test]
    fn updates_are_bound_to_the_installation_channel() {
        let stable: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let preview: Value =
            serde_json::from_str(include_str!("../tauri.preview.conf.json")).unwrap();
        assert_ne!(
            stable["plugins"]["updater"]["pubkey"],
            preview["plugins"]["updater"]["pubkey"]
        );
        for (config, channel) in [(&stable, Channel::Stable), (&preview, Channel::Preview)] {
            assert_eq!(
                Channel::for_app(config["identifier"].as_str().unwrap()).unwrap(),
                channel
            );
            let plugin = &config["plugins"]["updater"];
            assert_eq!(plugin["endpoints"], json!([channel.endpoint()]));
            assert_eq!(plugin["requireSignedVersion"], true);
        }
        assert!(Channel::for_app("other").is_err());
        let app = app();
        let updater = app.updater().unwrap();
        let mut preview = manifest("1.0.0", "signature");
        assert!(select(&updater, Channel::Preview, preview.clone()).is_err());
        for entry in preview["platforms"].as_object_mut().unwrap().values_mut() {
            entry["url"] = json!(entry["url"]
                .as_str()
                .unwrap()
                .replace("/v1.0.0/", "/tauri-preview/"));
        }
        assert!(select(&updater, Channel::Stable, preview.clone()).is_err());
        assert!(select(&updater, Channel::Preview, preview)
            .unwrap()
            .is_some());
    }

    #[test]
    fn rejects_old_releases_wrong_sources_and_stale_confirmations() {
        let app = app();
        let updater = app.updater().unwrap();
        for version in ["0.0.1", "0.1.0"] {
            assert!(select(&updater, Channel::Stable, manifest(version, "test"))
                .unwrap()
                .is_none());
        }
        assert!(select(
            &updater,
            Channel::Stable,
            json!({"version":"1.0.0", "platforms":{}})
        )
        .is_err());
        assert!(select(&updater, Channel::Stable, manifest("1.0.0", "")).is_err());
        let mut wrong = manifest("1.0.0", "test");
        for entry in wrong["platforms"].as_object_mut().unwrap().values_mut() {
            entry["url"] = json!("https://example.com/other.exe");
        }
        assert!(select(&updater, Channel::Stable, wrong).is_err());
        let update = select(&updater, Channel::Stable, manifest("1.0.0", "test"))
            .unwrap()
            .unwrap();
        let mut slot = Some(Candidate {
            update,
            verified: None,
        });
        assert!(candidate(&mut slot, None).is_err());
        assert!(candidate(&mut slot, Some(&json!("1.0.1"))).is_err());
        assert!(candidate(&mut slot, Some(&json!("1.0.0")))
            .unwrap()
            .verified
            .is_none());
        let maintenance = Maintenance::default();
        let _session = maintenance.gate.try_read().unwrap();
        assert!(maintenance.gate.try_write().is_err());
    }

    #[tokio::test]
    async fn enforces_response_limits_and_reports_progress() {
        let response = || reqwest::Response::from(tauri::http::Response::new("hello"));
        assert!(read_body(response(), 4, |_, _| {}).await.is_err());
        let mut received = 0;
        let data = read_body(response(), 5, |n, _| received = n).await.unwrap();
        assert_eq!(data, b"hello");
        assert_eq!(received, 5);
    }

    // Exercise the real updater against a temporary bundle only. It must not
    // touch the running test executable, an installed app, or a user's keys.
    #[cfg(target_os = "macos")]
    #[test]
    fn signed_update_replaces_only_the_disposable_macos_bundle() {
        use std::{fs, path::Path, process::Command};
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let app = app();
        let installed = root.join("old/Workbench.app/Contents/MacOS/workbench");
        let next = root.join("Workbench.app/Contents/MacOS/workbench");
        for (path, contents) in [(&installed, "old"), (&next, "new")] {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, contents).unwrap();
        }
        let cli =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../node_modules/@tauri-apps/cli/tauri.js");
        let run = |cmd: &mut Command| {
            let output = cmd
                .current_dir(root)
                .env_remove("TAURI_SIGNING_PRIVATE_KEY")
                .env_remove("TAURI_SIGNING_PRIVATE_KEY_PATH")
                .env("TAURI_SIGNING_PRIVATE_KEY_PASSWORD", "")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        let filename = format!(
            "DevTools-1.0.0-darwin-{}.app.tar.gz",
            std::env::consts::ARCH
        );
        run(Command::new("/usr/bin/tar")
            .env("COPYFILE_DISABLE", "1")
            .args(["-czf", &filename, "Workbench.app"]));
        run(Command::new("node").arg(&cli).args([
            "signer",
            "generate",
            "--ci",
            "-w",
            "fixture.key",
        ]));
        run(Command::new("node").arg(&cli).args([
            "signer",
            "sign",
            "--app-version",
            "1.0.0",
            "-f",
            "fixture.key",
            &filename,
        ]));
        let pubkey = fs::read_to_string(root.join("fixture.key.pub")).unwrap();
        let sig = fs::read_to_string(root.join(format!("{filename}.sig"))).unwrap();
        let updater = app
            .updater_builder()
            .pubkey(pubkey.trim())
            .executable_path(&installed)
            .build()
            .unwrap();
        let data = fs::read(root.join(&filename)).unwrap();
        let release = |version| {
            select(&updater, Channel::Stable, manifest(version, sig.trim()))
                .unwrap()
                .unwrap()
        };
        assert!(release("1.0.1").install(&data).is_err());
        let update = release("1.0.0");
        assert!(update.install(b"corrupt").is_err());
        assert_eq!(fs::read_to_string(&installed).unwrap(), "old");
        let mut wrong_platform = update.clone();
        wrong_platform.download_url.set_path("/other.app.tar.gz");
        assert!(verify_package(&wrong_platform, &data).is_err());
        verify_package(&update, &data).unwrap();
        update.install(&data).unwrap();
        assert_eq!(fs::read_to_string(installed).unwrap(), "new");
    }
}
