#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod artwork;
mod assets;
mod audio_devices;
mod metadata;
mod scanner;
mod server;
mod soulseek;
mod state;
#[cfg(target_os = "linux")]
mod uninstall;

use artwork::ArtworkEngine;
use audio_devices::hardware_topology_signature;
use server::{start_loopback_server, FolderPickerFn};
use soulseek::SoulseekEngine;
use state::AppState;
use std::path::PathBuf;
use std::sync::{mpsc, Arc};
use std::time::Duration;
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

#[cfg(windows)]
fn show_windows_startup_error(msg: &str) {
    use windows::core::PCWSTR;
    use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
    let title: Vec<u16> = "CachyMusic".encode_utf16().chain(std::iter::once(0)).collect();
    let body: Vec<u16> = msg.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        MessageBoxW(
            None,
            PCWSTR(body.as_ptr()),
            PCWSTR(title.as_ptr()),
            MB_OK | MB_ICONERROR,
        );
    }
}

#[cfg(target_os = "linux")]
fn configure_linux_env() {
    if std::env::var_os("APPDIR").is_some()
        && std::env::var("GST_REGISTRY_REUSE_PLUGIN_SCANNER")
            .map(|v| v == "no")
            .unwrap_or(true)
    {
        std::env::set_var("GST_REGISTRY_REUSE_PLUGIN_SCANNER", "yes");
    }
    if std::env::var_os("GST_REGISTRY_1_0").is_none() {
        if let Some(cache) = dirs::cache_dir() {
            std::env::set_var("GST_REGISTRY_1_0", cache.join("CachyMusic").join("gstreamer-1.0.bin"));
        }
    }
}

fn main() {
    #[cfg(target_os = "linux")]
    if let Some(code) = uninstall::maybe_handle_cli() {
        std::process::exit(code);
    }

    #[cfg(target_os = "linux")]
    configure_linux_env();
    let app_state = Arc::new(AppState::new().expect("Failed initializing CachyMusic state"));
    let artwork = Arc::new(ArtworkEngine::new(&app_state.cache_dir));
    let soulseek = SoulseekEngine::new(Arc::clone(&app_state), Arc::clone(&artwork));
    let soulseek_for_exit = Arc::clone(&soulseek);

    let build_res = tauri::Builder::default()
        .setup(move |app| {
            let handle_for_picker = app.handle().clone();
            let folder_picker: FolderPickerFn = Arc::new(move |initial_dir| {
                let (tx, rx) = mpsc::sync_channel::<Option<String>>(1);
                let init = initial_dir;
                if handle_for_picker
                    .run_on_main_thread(move || {
                        let mut dlg = rfd::FileDialog::new();
                        if let Some(ref d) = init {
                            let p = PathBuf::from(d);
                            if p.is_dir() {
                                dlg = dlg.set_directory(p);
                            }
                        }
                        let chosen = dlg
                            .pick_folder()
                            .map(|p| p.to_string_lossy().into_owned());
                        let _ = tx.send(chosen);
                    })
                    .is_err()
                {
                    return None;
                }
                rx.recv().unwrap_or(None)
            });

            let port = start_loopback_server(
                Arc::clone(&app_state),
                Arc::clone(&artwork),
                Arc::clone(&soulseek),
                folder_picker,
            )?;

            let init_script = format!(
                r#"
(function() {{
  if (window.CachyDesktop) return;
  const api = {{
    isDesktop: true,
    isWebKitGtk: {is_webkitgtk},
    version: "3.0.0-dev.7.57",
    chooseFolder: async function(opts) {{
      const res = await fetch('php/api/browse_folder.php', {{
        method: 'POST',
        headers: {{ 'Content-Type': 'application/json' }},
        body: JSON.stringify(opts && typeof opts === 'object' ? opts : {{}}),
        cache: 'no-store'
      }});
      return res.json();
    }},
    getAudioOutputDevices: async function() {{
      const res = await fetch('php/api/audio_devices.php', {{ cache: 'no-store' }});
      return res.json();
    }},
    setTitleBarTheme: async function() {{
      return true;
    }}
  }};
  Object.defineProperty(window, 'CachyDesktop', {{
    value: Object.freeze(api),
    writable: false,
    configurable: false,
    enumerable: true
  }});
  try {{
    if (typeof navigator !== 'undefined' && navigator.serviceWorker && navigator.serviceWorker.getRegistrations) {{
      navigator.serviceWorker.getRegistrations()
        .then((regs) => regs.forEach((r) => {{ try {{ r.unregister(); }} catch (_) {{}} }}))
        .catch(() => {{}});
    }}
  }} catch (_) {{}}
}})();
"#,
                is_webkitgtk = cfg!(target_os = "linux")
            );

            let url: tauri::Url = format!("http://127.0.0.1:{port}/index.html").parse()?;
            let allowed_port = port;
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("CachyMusic")
                .inner_size(1280.0, 820.0)
                .min_inner_size(960.0, 640.0)
                .resizable(true)
                .initialization_script(init_script)
                .on_navigation(move |nav_url| {
                    let scheme = nav_url.scheme();
                    if scheme == "about" || scheme == "blob" || scheme == "data" {
                        return true;
                    }
                    if scheme == "http" && nav_url.port() == Some(allowed_port) {
                        if let Some(host) = nav_url.host_str() {
                            return host == "127.0.0.1" || host == "localhost";
                        }
                    }
                    false
                })
                .build()?;

            let handle_for_hotplug = app.handle().clone();
            std::thread::spawn(move || {
                let mut prev_sig = hardware_topology_signature();
                loop {
                    std::thread::sleep(Duration::from_secs(2));
                    let cur_sig = hardware_topology_signature();
                    if cur_sig != prev_sig {
                        prev_sig = cur_sig;
                        if let Some(win) = handle_for_hotplug.get_webview_window("main") {
                            let _ = win.eval(
                                "window.dispatchEvent(new Event('cachy:audio-devices-changed'));",
                            );
                        }
                    }
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!());

    match build_res {
        Ok(app) => {
            app.run(move |_handle, event| {
                if matches!(event, RunEvent::Exit | RunEvent::ExitRequested { .. }) {
                    soulseek_for_exit.disconnect();
                }
            });
        }
        Err(err) => {
            #[cfg(windows)]
            show_windows_startup_error(&format!(
                "CachyMusic could not initialize the desktop window ({err}). If Microsoft Edge WebView2 Runtime is missing, run MicrosoftEdgeWebview2Setup.exe included with CachyMusic."
            ));
            #[cfg(not(windows))]
            eprintln!("CachyMusic startup error: {err}");
        }
    }
}
