//! Built only with --features bench-hooks. No benchmark IPC exists in the DMG.
use serde_json::Value;
use tauri::{
    webview::{PageLoadEvent, PageLoadPayload},
    Webview,
};

pub fn on_load(view: &Webview, page: &PageLoadPayload<'_>) {
    if page.event() != PageLoadEvent::Finished || std::env::var_os("DEVTOOLS_BENCH_FILE").is_none()
    {
        return;
    }
    let script = include_str!("../../scripts/bench-renderer.js");
    let (scenario, after) = match std::env::var("DEVTOOLS_BENCH_SCENARIO").as_deref() {
        Ok("postgres") => ("postgres", String::new()),
        Ok("services") => (
            "idle",
            format!(".then({})", include_str!("../../scripts/bench-services.js")),
        ),
        Ok("services-smoke") => (
            "idle",
            format!(".then({})", include_str!("../../scripts/services-smoke.js")),
        ),
        Ok("pg-smoke") => (
            "postgres",
            format!(".then({})", include_str!("../../scripts/pg-smoke.js")),
        ),
        _ => ("idle", String::new()),
    };
    let port = std::env::var("PGPORT")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(56413);
    view.eval(format!("{script}('{scenario}',{port}){after}.then(payload=>window.__TAURI__.core.invoke('bench_ready',{{payload}}))")).expect("benchmark eval");
}

#[tauri::command]
pub fn bench_ready(payload: Value) -> Result<(), String> {
    let path = std::env::var_os("DEVTOOLS_BENCH_DIR")
        .map(std::path::PathBuf::from)
        .ok_or("missing profile")?
        .join("ready.json");
    if std::env::var_os("DEVTOOLS_BENCH_FILE").as_deref() != Some(path.as_os_str()) {
        return Err("invalid benchmark path".into());
    }
    std::fs::write(path, payload.to_string()).map_err(|e| e.to_string())
}
