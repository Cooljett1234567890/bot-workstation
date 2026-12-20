// Tauri shell: the OS window plus the lifecycle of the Node core sidecar — on
// desktop. On Android/iOS the Rust half is only a thin bridge: the phone talks to
// the core running on the laptop (paired over Tailscale), so there is nothing to
// spawn and nothing to supervise.
//
// Deliberately thin. Rust owns: the WebKitGTK window, spawning/killing the core,
// and reporting real memory use. Everything about bots lives in the Node core.

#[cfg(desktop)]
use tauri::Manager;
use tauri::RunEvent;

#[cfg(desktop)]
use std::process::{Child, Command, Stdio};
#[cfg(desktop)]
use std::sync::Mutex;

// ── desktop sidecar ───────────────────────────────────────────────────────────
#[cfg(desktop)]
struct Sidecar(Mutex<Option<Child>>);

#[cfg(desktop)]
fn data_dir() -> std::path::PathBuf {
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
    std::path::PathBuf::from(home).join(".local/share/bot-workstation")
}

#[cfg(desktop)]
fn core_entry() -> std::path::PathBuf {
    // dev: run from the repo; installed: the bundled resource
    if let Ok(p) = std::env::var("BOTWS_CORE") {
        return std::path::PathBuf::from(p);
    }
    let repo = std::env::var("HOME")
        .map(|h| format!("{h}/Projects/bot-workstation/core/server.mjs"))
        .unwrap_or_default();
    if std::path::Path::new(&repo).exists() {
        return repo.into();
    }
    std::path::PathBuf::from("core/server.mjs")
}

#[cfg(desktop)]
fn spawn_core() -> Option<Child> {
    let entry = core_entry();
    let port = std::env::var("BOTWS_PORT").unwrap_or_else(|_| "7787".into());
    let mut cmd = Command::new("node");
    cmd.arg(&entry)
        .arg("--port")
        .arg(&port)
        .env("BOTWS_PORT", &port)
        // AppImage sets LD_LIBRARY_PATH to its bundled libs, which can break
        // the system Node sidecar (e.g. libffi version mismatch). Let Node use
        // the system libraries.
        .env_remove("LD_LIBRARY_PATH")
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // Respect an explicit BOTWS_DATA (repo checkout/launcher); installed builds
    // default to the per-user data dir.
    if std::env::var("BOTWS_DATA").is_err() {
        cmd.env("BOTWS_DATA", data_dir());
    }
    cmd.spawn().ok()
}

#[cfg(desktop)]
#[tauri::command]
fn core_info(sidecar: tauri::State<Sidecar>) -> serde_json::Value {
    let mut guard = sidecar.0.lock().unwrap();
    let running = match guard.as_mut() {
        Some(child) => matches!(child.try_wait(), Ok(None)),
        None => false,
    };
    let pid = guard.as_ref().map(|c| c.id());
    serde_json::json!({ "running": running, "pid": pid })
}

#[cfg(desktop)]
#[tauri::command]
fn memory_report() -> serde_json::Value {
    let mut sys = sysinfo::System::new();
    sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
    let me = sysinfo::get_current_pid().ok();
    let mut shell_mb = 0.0;
    let mut core_mb = 0.0;
    let mut node_children = 0;
    for (pid, proc_) in sys.processes() {
        let rss = proc_.memory() as f64 / 1_048_576.0;
        if Some(*pid) == me {
            shell_mb = rss;
        }
        if proc_.name().to_string_lossy().starts_with("node") {
            core_mb += rss;
            node_children += 1;
        }
    }
    serde_json::json!({
        "shellMb": shell_mb,
        "nodeMb": core_mb,
        "nodeProcesses": node_children
    })
}

// Mobile builds expose nothing to the desktop-only UI code paths.
#[cfg(mobile)]
#[tauri::command]
fn core_info() -> serde_json::Value {
    serde_json::json!({ "running": false, "pid": null, "mobile": true })
}

#[cfg(mobile)]
#[tauri::command]
fn memory_report() -> serde_json::Value {
    serde_json::json!({ "shellMb": 0.0, "nodeMb": 0.0, "nodeProcesses": 0 })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_shell::init());

    #[cfg(desktop)]
    let builder = builder
        // Voice input needs microphone access in the embedded webview.
        .on_permission_request(|_, kind| match kind {
            tauri::webview::PermissionKind::Microphone => tauri::webview::PermissionResponse::Allow,
            _ => tauri::webview::PermissionResponse::Default,
        })
        .manage(Sidecar(Mutex::new(spawn_core())));

    builder
        .invoke_handler(tauri::generate_handler![core_info, memory_report])
        .setup(|app| {
            let handle = app.handle().clone();
            #[cfg(desktop)]
            std::thread::spawn(move || {
                let port = std::env::var("BOTWS_PORT").unwrap_or_else(|_| "7787".into());
                let url = format!("http://127.0.0.1:{port}/");
                for _ in 0..60 {
                    if std::net::TcpStream::connect(("127.0.0.1", port.parse().unwrap_or(7787)))
                        .is_ok()
                    {
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(150));
                }
                if let Some(w) = handle.get_webview_window("main") {
                    let _ = w.eval(&format!("location.href = {url:?}"));
                }
            });
            // On mobile the bundled shell needs nothing beyond being loaded: the
            // core lives on the laptop and the UI pairs over the tailnet.
            #[cfg(mobile)]
            let _ = &handle;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let RunEvent::ExitRequested { .. } | RunEvent::Exit = event {
                #[cfg(desktop)]
                if let Some(state) = app.try_state::<Sidecar>() {
                    if let Ok(mut g) = state.0.lock() {
                        if let Some(mut child) = g.take() {
                            let _ = child.kill();
                        }
                    }
                }
                let _ = app;
            }
        });
}
