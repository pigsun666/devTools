//! Uninstall only this running copy. No file paths, commands or deletion options
//! come from the webview, and the application never removes its data directory.
use crate::pg::Result;
use serde_json::Value;
#[cfg(any(test, windows, target_os = "macos"))]
use std::path::{Path, PathBuf};
#[cfg(any(windows, target_os = "macos"))]
use tauri::Manager;
use tauri::WebviewWindow;

pub async fn start(window: &WebviewWindow) -> Result<Value> {
    #[cfg(any(windows, target_os = "macos"))]
    {
        let config = window.config();
        let product = config.product_name.as_deref().ok_or("无法识别当前应用。")?;
        #[cfg(windows)]
        let action = start_nsis(product)?;
        #[cfg(target_os = "macos")]
        let action = mac::confirm_and_remove(window, product, &config.identifier).await?;
        if action != "cancelled" {
            window.app_handle().exit(0);
        }
        Ok(Value::from(action))
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = window;
        Err("请使用系统的软件管理器卸载本应用。".into())
    }
}

#[cfg(windows)]
fn start_nsis(product: &str) -> Result<&'static str> {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    // Tauri NSIS currentUser installs use the product name, not the bundle ID.
    let key = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(format!(
            r"Software\Microsoft\Windows\CurrentVersion\Uninstall\{product}"
        ))
        .map_err(|_| "找不到当前应用的安装记录，请从 Windows 设置的“已安装的应用”卸载。")?;
    let read = |name: &str| {
        key.get_value::<String, _>(name)
            .map_err(|_| "卸载信息不完整，请从 Windows 设置的“已安装的应用”卸载。")
    };
    let exe = std::env::current_exe().map_err(|_| "无法定位当前应用。")?;
    let helper = nsis_target(
        &exe,
        &read("MainBinaryName")?,
        &read("InstallLocation")?,
        &read("UninstallString")?,
    )?;
    // Never execute the registry value, invoke a shell or request silent removal.
    std::process::Command::new(helper)
        .spawn()
        .map_err(|e| format!("无法启动卸载向导：{e}"))?;
    Ok("started")
}

#[cfg(any(test, windows))]
fn nsis_target(exe: &Path, binary: &str, location: &str, uninstall: &str) -> Result<PathBuf> {
    let mismatch = "安装记录与当前应用不匹配，请从 Windows 设置的“已安装的应用”卸载。";
    let dir = exe.parent().ok_or(mismatch)?;
    let helper = dir.join("uninstall.exe");
    // The NSIS template quotes both paths and supplies no arguments. Compare
    // strings only, without resolving a registry-provided path on the filesystem.
    let quoted = |path: &Path| format!("\"{}\"", path.display());
    if !exe.is_absolute()
        || !exe
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case(binary))
        || !location.eq_ignore_ascii_case(&quoted(dir))
        || !uninstall.eq_ignore_ascii_case(&quoted(&helper))
    {
        return Err(mismatch.into());
    }
    if !helper.symlink_metadata().is_ok_and(|meta| meta.is_file()) {
        return Err("未找到有效的卸载程序，请重新安装后再卸载。".into());
    }
    Ok(helper)
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use objc2_foundation::{NSBundle, NSFileManager, NSURL};
    use rfd::{AsyncMessageDialog, MessageButtons, MessageDialogResult, MessageLevel};
    use std::os::unix::fs::MetadataExt;

    #[derive(Debug, Eq, PartialEq)]
    struct Target {
        bundle: PathBuf,
        identity: (u64, u64),
        trash: bool,
    }

    fn is_standard(bundle: &Path, product: &str, home: Option<&Path>) -> bool {
        let filename = format!("{product}.app");
        bundle == Path::new("/Applications").join(&filename)
            || home.is_some_and(|dir| bundle == dir.join("Applications").join(filename))
    }

    fn current_target(product: &str, identifier: &str) -> Result<Target> {
        let invalid = "无法验证当前应用包，请退出后在 Finder 中手动卸载。";
        let app = NSBundle::mainBundle();
        let bundle = app.bundleURL().to_file_path().ok_or(invalid)?;
        let exe = std::env::current_exe().map_err(|_| invalid)?;
        let meta = bundle.symlink_metadata().map_err(|_| invalid)?;
        if !meta.is_dir()
            || bundle.extension().is_none_or(|ext| ext != "app")
            || app
                .bundleIdentifier()
                .is_none_or(|id| id.to_string() != identifier)
            || app
                .executableURL()
                .and_then(|url| url.to_file_path())
                .as_deref()
                != Some(&exe)
            || exe
                .parent()
                .is_none_or(|parent| parent != bundle.join("Contents/MacOS"))
            || exe.canonicalize().map_err(|_| invalid)? != exe
        {
            return Err(invalid.into());
        }
        if bundle.iter().any(|part| part == "AppTranslocation") {
            return Err(
                "当前应用在 macOS 隔离目录运行，请退出后在 Finder 中找到原始应用并移入废纸篓。"
                    .into(),
            );
        }
        Ok(Target {
            trash: is_standard(&bundle, product, dirs::home_dir().as_deref()),
            bundle,
            identity: (meta.dev(), meta.ino()),
        })
    }

    pub(super) async fn confirm_and_remove(
        window: &WebviewWindow,
        product: &str,
        identifier: &str,
    ) -> Result<&'static str> {
        let target = current_target(product, identifier)?;
        let (button, action) = if target.trash {
            ("移入废纸篓", "将把此应用移入废纸篓并退出。")
        } else {
            ("在 Finder 中显示", "将退出并在 Finder 中选中此应用。按 ⌘⌫ 移入废纸篓。如果从磁盘映像运行，推出映像即可。")
        };
        let answer = AsyncMessageDialog::new()
            .set_parent(window)
            .set_title(format!("卸载 {product}？"))
            .set_level(MessageLevel::Warning)
            .set_description(format!(
                "请先保存工作并处理未提交的事务。{action}连接配置和已保存的查询会保留。\n\n{}",
                target.bundle.display()
            ))
            .set_buttons(MessageButtons::OkCancelCustom(button.into(), "取消".into()))
            .show()
            .await;
        if answer != MessageDialogResult::Custom(button.into()) {
            return Ok("cancelled");
        }
        // A background update or a Finder move may have replaced the bundle
        // while the confirmation sheet was open.
        if current_target(product, identifier)? != target {
            return Err("应用位置或内容已改变，请重新打开应用后重试。".into());
        }
        if target.trash {
            let url = NSURL::from_directory_path(&target.bundle).ok_or("无法定位应用包。")?;
            NSFileManager::defaultManager()
                .trashItemAtURL_resultingItemURL_error(&url, None)
                .map_err(|_| "无法移入废纸篓，请退出后在 Finder 中手动移入废纸篓。")?;
            Ok("trashed")
        } else {
            let status = std::process::Command::new("/usr/bin/open")
                .arg("-R")
                .arg(&target.bundle)
                .status();
            if !status.is_ok_and(|status| status.success()) {
                return Err("无法在 Finder 中显示当前应用，请退出后手动卸载。".into());
            }
            Ok("revealed")
        }
    }

    #[test]
    fn only_the_exact_installed_product_is_auto_trashed() {
        let home = Path::new("/Users/test");
        let allowed = |path: &str| is_standard(Path::new(path), "Workbench Tauri", Some(home));
        assert!(allowed("/Applications/Workbench Tauri.app"));
        assert!(allowed("/Users/test/Applications/Workbench Tauri.app"));
        assert!(!allowed("/Applications/Workbench.app"));
        assert!(!allowed("/Users/other/Applications/Workbench Tauri.app"));
        assert!(!allowed("/Volumes/Installer/Workbench Tauri.app"));
        assert!(!allowed("/Applications/Tools/Workbench Tauri.app"));
        assert!(!allowed("/Users/test/Downloads/Workbench Tauri.app"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn nsis_requires_the_running_installation_and_an_interactive_command() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("DevTools 测试");
        fs::create_dir(&dir).unwrap();
        let exe = dir.join("workbench.exe");
        let helper = dir.join("uninstall.exe");
        let location = format!("\"{}\"", dir.display());
        let command = format!("\"{}\"", helper.display());
        let target = |binary: &str, folder: &str, cmd: &str| nsis_target(&exe, binary, folder, cmd);
        assert!(target("workbench.exe", &location, &command).is_err());
        fs::write(&helper, []).unwrap();
        assert_eq!(
            target("workbench.exe", &location, &command).unwrap(),
            helper
        );
        assert!(target("electron.exe", &location, &command).is_err());
        assert!(target("workbench.exe", "another install", &command).is_err());
        assert!(target("workbench.exe", &location, "other.exe").is_err());
        assert!(target("workbench.exe", &location, &format!("{command} /S")).is_err());
        #[cfg(unix)]
        {
            fs::rename(&helper, &exe).unwrap();
            std::os::unix::fs::symlink(&exe, &helper).unwrap();
            assert!(target("workbench.exe", &location, &command).is_err());
        }
    }
}
