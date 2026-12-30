#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(feature = "bench-hooks")]
mod bench;
mod pg;
mod workspace;

use serde_json::Value;
use workspace::Workspace;

#[tauri::command]
async fn desktop(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Workspace>,
    method: String,
    args: Vec<Value>,
) -> pg::Result<Value> {
    if window.label() != "main" {
        return Err("未知的工作区。".into());
    }
    state.dispatch(&window, &method, &args).await
}

fn main() {
    let app = tauri::Builder::default().manage(Workspace::default());
    #[cfg(feature = "bench-hooks")]
    let app = app
        .on_page_load(bench::on_load)
        .invoke_handler(tauri::generate_handler![desktop, bench::bench_ready]);
    #[cfg(not(feature = "bench-hooks"))]
    let app = app.invoke_handler(tauri::generate_handler![desktop]);
    app.run(tauri::generate_context!())
        .expect("无法启动 PostgreSQL 原型");
}
