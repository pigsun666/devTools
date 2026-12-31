#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(feature = "bench-hooks")]
mod bench;
mod files;
mod kafka;
mod migration;
mod pg;
mod redis;
mod service;
mod uninstall;
mod updates;
mod vault;
mod workspace;

use serde_json::Value;
use workspace::Workspace;

#[tauri::command]
async fn desktop(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Workspace>,
    maintenance: tauri::State<'_, updates::Maintenance>,
    method: String,
    args: Vec<Value>,
) -> pg::Result<Value> {
    if window.label() != "main" {
        return Err("未知的工作区。".into());
    }
    // Never race a database operation (including a commit or an import) with exit.
    if matches!(
        method.as_str(),
        "installUpdate" | "uninstallApp" | "commitMigration"
    ) {
        let _exclusive = maintenance
            .gate
            .try_write()
            .map_err(|_| "有操作正在进行，请稍后重试。")?;
        state.ensure_can_exit()?;
        return match method.as_str() {
            "commitMigration" => state.commit_migration(args.first()),
            "uninstallApp" => uninstall::start(&window).await,
            _ => maintenance.install(&window, args.first()).await,
        };
    }
    let _active = maintenance
        .gate
        .try_read()
        .map_err(|_| "正在迁移数据、安装更新或卸载应用。")?;
    match method.as_str() {
        "appInfo" => Ok(updates::info(&window)),
        "checkUpdate" => maintenance.check(&window).await,
        "downloadUpdate" => maintenance.download(&window, args.first()).await,
        _ => state.dispatch(&window, &method, &args).await,
    }
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(updates::Maintenance::default())
        .manage(Workspace::default());
    #[cfg(feature = "bench-hooks")]
    let app = app
        .on_page_load(bench::on_load)
        .invoke_handler(tauri::generate_handler![desktop, bench::bench_ready]);
    #[cfg(not(feature = "bench-hooks"))]
    let app = app.invoke_handler(tauri::generate_handler![desktop]);
    let context = tauri::generate_context!();
    #[cfg(feature = "bench-hooks")]
    let context = {
        let mut context = context;
        if std::env::var_os("DEVTOOLS_BENCH_FILE").is_some() {
            context.config_mut().app.windows[0].incognito = true;
        }
        context
    };
    app.run(context).expect("无法启动 DevTools Workbench");
}
