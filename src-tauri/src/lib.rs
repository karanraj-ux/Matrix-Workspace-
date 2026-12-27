use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, State, WebviewWindow,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PerchEdge {
    Top,
    Bottom,
    Left,
    Right,
}

impl Default for PerchEdge {
    fn default() -> Self {
        Self::Top
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PerchState {
    pub edge: PerchEdge,
    pub expanded: bool,
    pub auto_hide: bool,
    pub hide_on_fullscreen: bool,
    pub oled_mode: bool,
}

impl Default for PerchState {
    fn default() -> Self {
        Self {
            edge: PerchEdge::Top,
            expanded: false,
            auto_hide: false,
            hide_on_fullscreen: true,
            oled_mode: true,
        }
    }
}

struct AppPerchState(Mutex<PerchState>);

const EDGE_MARGIN: f64 = 10.0;

fn state_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("perch-state.json"))
}

fn load_state(app: &AppHandle) -> PerchState {
    let Some(path) = state_path(app) else {
        return PerchState::default();
    };
    let Ok(raw) = fs::read_to_string(path) else {
        return PerchState::default();
    };
    serde_json::from_str::<PerchState>(&raw).unwrap_or_default()
}

fn save_state(app: &AppHandle, state: &PerchState) {
    let Some(path) = state_path(app) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(state) {
        let _ = fs::write(path, json);
    }
}

fn apply_perch_geometry(window: &WebviewWindow, state: &PerchState) -> Result<(), String> {
    let monitor = window
        .current_monitor()
        .map_err(|e| e.to_string())?
        .or_else(|| window.primary_monitor().ok().flatten())
        .ok_or_else(|| "No monitor detected".to_string())?;

    let scale = monitor.scale_factor();
    let mon_pos = monitor.position();
    let mon_size = monitor.size();

    let origin_x = mon_pos.x as f64 / scale;
    let origin_y = mon_pos.y as f64 / scale;
    let screen_w = mon_size.width as f64 / scale;
    let screen_h = mon_size.height as f64 / scale;

    let (w, h) = match (state.edge, state.expanded) {
        (PerchEdge::Top | PerchEdge::Bottom, false) => (248.0, 42.0),
        (PerchEdge::Left | PerchEdge::Right, false) => (44.0, 220.0),
        (PerchEdge::Top | PerchEdge::Bottom, true) => {
            (720.0_f64.min(screen_w - 32.0), 480.0_f64.min(screen_h - 64.0))
        }
        (PerchEdge::Left | PerchEdge::Right, true) => {
            (368.0_f64.min(screen_w - 32.0), 720.0_f64.min(screen_h - 64.0))
        }
    };

    let (x, y) = match state.edge {
        PerchEdge::Top => (origin_x + (screen_w - w) / 2.0, origin_y + EDGE_MARGIN),
        PerchEdge::Bottom => (
            origin_x + (screen_w - w) / 2.0,
            origin_y + screen_h - h - EDGE_MARGIN - 40.0,
        ),
        PerchEdge::Left => (origin_x + EDGE_MARGIN, origin_y + (screen_h - h) / 2.0),
        PerchEdge::Right => (
            origin_x + screen_w - w - EDGE_MARGIN,
            origin_y + (screen_h - h) / 2.0,
        ),
    };

    window
        .set_size(LogicalSize::new(w, h))
        .map_err(|e| e.to_string())?;
    window
        .set_position(LogicalPosition::new(x, y))
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn sync_and_emit(app: &AppHandle, state: &PerchState) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        apply_perch_geometry(&window, state)?;
        if state.expanded {
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
    save_state(app, state);
    let _ = app.emit("perch:state-changed", state.clone());
    Ok(())
}

#[tauri::command]
fn get_perch_state(state: State<'_, AppPerchState>) -> PerchState {
    state.0.lock().map(|s| s.clone()).unwrap_or_default()
}

#[tauri::command]
fn set_perch_edge(
    app: AppHandle,
    state: State<'_, AppPerchState>,
    edge: PerchEdge,
) -> Result<PerchState, String> {
    let snapshot = {
        let mut guard = state.0.lock().map_err(|_| "State lock poisoned".to_string())?;
        guard.edge = edge;
        guard.clone()
    };
    sync_and_emit(&app, &snapshot)?;
    Ok(snapshot)
}

#[tauri::command]
fn set_perch_expanded(
    app: AppHandle,
    state: State<'_, AppPerchState>,
    expanded: bool,
) -> Result<PerchState, String> {
    let snapshot = {
        let mut guard = state.0.lock().map_err(|_| "State lock poisoned".to_string())?;
        guard.expanded = expanded;
        guard.clone()
    };
    sync_and_emit(&app, &snapshot)?;
    Ok(snapshot)
}

#[tauri::command]
fn update_perch_prefs(
    app: AppHandle,
    state: State<'_, AppPerchState>,
    auto_hide: bool,
    hide_on_fullscreen: bool,
    oled_mode: bool,
) -> Result<PerchState, String> {
    let snapshot = {
        let mut guard = state.0.lock().map_err(|_| "State lock poisoned".to_string())?;
        guard.auto_hide = auto_hide;
        guard.hide_on_fullscreen = hide_on_fullscreen;
        guard.oled_mode = oled_mode;
        guard.clone()
    };
    save_state(&app, &snapshot);
    let _ = app.emit("perch:state-changed", snapshot.clone());
    Ok(snapshot)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopOAuthResult {
    code: String,
    redirect_uri: String,
}

fn url_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

fn url_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_query_param(query: &str, key: &str) -> Option<String> {
    for pair in query.split('&') {
        let mut parts = pair.splitn(2, '=');
        let k = parts.next()?;
        let v = parts.next().unwrap_or("");
        if k == key {
            return Some(url_decode(v));
        }
    }
    None
}

#[tauri::command]
async fn start_desktop_oauth(
    app: AppHandle,
    client_id: String,
    scope: String,
) -> Result<DesktopOAuthResult, String> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| format!("Port bind failed: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Local addr error: {e}"))?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{port}/oauth/callback");

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let state_token = format!("ud-{port}-{nanos:x}");

    let auth_url = format!(
        "https://accounts.google.com/o/oauth2/v2/auth?client_id={}&redirect_uri={}&response_type=code&scope={}&access_type=offline&prompt=consent&state={}",
        url_encode(client_id.trim()),
        url_encode(&redirect_uri),
        url_encode(scope.trim()),
        url_encode(&state_token),
    );

    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(&auth_url, None::<&str>)
        .map_err(|e| format!("Could not open browser: {e}"))?;

    let (tx, rx) = std::sync::mpsc::channel::<Result<DesktopOAuthResult, String>>();
    let redirect_clone = redirect_uri.clone();

    std::thread::spawn(move || {
        let _ = listener.set_nonblocking(false);
        let deadline = std::time::Instant::now() + Duration::from_secs(180);
        let _ = listener.set_nonblocking(true);

        loop {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                    let mut buf = [0u8; 4096];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");
                    let path_part = first_line.split_whitespace().nth(1).unwrap_or("");

                    if let Some((_, query)) = path_part.split_once('?') {
                        let got_state = parse_query_param(query, "state").unwrap_or_default();
                        let got_code = parse_query_param(query, "code");
                        let got_err = parse_query_param(query, "error");

                        let (ok, msg) = if got_state != state_token {
                            (false, "Sign-in state mismatch. Please try again from UseDrive.")
                        } else if let Some(err) = got_err {
                            (false, if err == "access_denied" { "Sign-in was cancelled." } else { "Google Sign-In failed. Please try again." })
                        } else if got_code.is_some() {
                            (true, "You're signed in to UseDrive! You can close this tab and return to the app.")
                        } else {
                            (false, "Missing authorization code.")
                        };

                        let html = format!(
                            "<!doctype html><html><body style='font-family:system-ui;background:#000;color:#f5f5f7;display:flex;align-items:center;justify-content:center;height:100vh;margin:0'><div style='text-align:center;padding:24px'><h2 style='margin:0 0 8px'>{}</h2><p style='color:#98989d;margin:0'>{}</p></div></body></html>",
                            if ok { "Connected" } else { "Sign-In Issue" },
                            msg
                        );
                        let resp = format!(
                            "HTTP/1.1 {} OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            if ok { "200" } else { "400" },
                            html.len(),
                            html
                        );
                        let _ = stream.write_all(resp.as_bytes());
                        let _ = stream.flush();

                        if ok {
                            let _ = tx.send(Ok(DesktopOAuthResult {
                                code: got_code.unwrap_or_default(),
                                redirect_uri: redirect_clone,
                            }));
                        } else {
                            let _ = tx.send(Err(msg.to_string()));
                        }
                        break;
                    }
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    if std::time::Instant::now() > deadline {
                        let _ = tx.send(Err("Sign-in timed out. Please try again.".to_string()));
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(120));
                }
                Err(e) => {
                    let _ = tx.send(Err(format!("Callback listener error: {e}")));
                    break;
                }
            }
        }
    });

    rx.recv_timeout(Duration::from_secs(185))
        .map_err(|_| "Sign-in timed out.".to_string())?
}

#[tauri::command]
fn open_external_url(app: AppHandle, url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return Err("Blocked non-HTTP(S) URL".to_string());
    }
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(trimmed, None::<&str>)
        .map_err(|e| e.to_string())
}

fn toggle_expanded(app: &AppHandle) {
    let Some(state) = app.try_state::<AppPerchState>() else {
        return;
    };
    let snapshot = {
        let Ok(mut guard) = state.0.lock() else {
            return;
        };
        guard.expanded = !guard.expanded;
        guard.clone()
    };
    let _ = sync_and_emit(app, &snapshot);
}

fn set_edge_from_tray(app: &AppHandle, edge: PerchEdge) {
    let Some(state) = app.try_state::<AppPerchState>() else {
        return;
    };
    let snapshot = {
        let Ok(mut guard) = state.0.lock() else {
            return;
        };
        guard.edge = edge;
        guard.clone()
    };
    let _ = sync_and_emit(app, &snapshot);
}

pub fn run() {
    let shortcut = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::KeyM);

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, triggered, event| {
                    if triggered == &shortcut && event.state() == ShortcutState::Pressed {
                        toggle_expanded(app);
                    }
                })
                .build(),
        )
        .setup(move |app| {
            let mut initial = load_state(app.handle());
            initial.expanded = false;
            app.manage(AppPerchState(Mutex::new(initial.clone())));

            if let Some(window) = app.get_webview_window("main") {
                let _ = apply_perch_geometry(&window, &initial);
            }

            let toggle_i = MenuItem::with_id(app, "toggle", "Toggle Perch (Ctrl+Shift+M)", true, None::<&str>)?;
            let sep1 = PredefinedMenuItem::separator(app)?;
            let top_i = MenuItem::with_id(app, "edge_top", "Dock Top Island", true, None::<&str>)?;
            let bottom_i = MenuItem::with_id(app, "edge_bottom", "Dock Bottom Glass Dock", true, None::<&str>)?;
            let left_i = MenuItem::with_id(app, "edge_left", "Dock Left Edge Pill", true, None::<&str>)?;
            let right_i = MenuItem::with_id(app, "edge_right", "Dock Right Edge Pill", true, None::<&str>)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let quit_i = MenuItem::with_id(app, "quit", "Quit UseDrive", true, None::<&str>)?;

            let menu = Menu::with_items(
                app,
                &[&toggle_i, &sep1, &top_i, &bottom_i, &left_i, &right_i, &sep2, &quit_i],
            )?;

            TrayIconBuilder::new()
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "toggle" => toggle_expanded(app),
                    "edge_top" => set_edge_from_tray(app, PerchEdge::Top),
                    "edge_bottom" => set_edge_from_tray(app, PerchEdge::Bottom),
                    "edge_left" => set_edge_from_tray(app, PerchEdge::Left),
                    "edge_right" => set_edge_from_tray(app, PerchEdge::Right),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_expanded(tray.app_handle());
                    }
                })
                .build(app)?;

            let _ = app.global_shortcut().register(shortcut);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_perch_state,
            set_perch_edge,
            set_perch_expanded,
            update_perch_prefs,
            open_external_url,
            start_desktop_oauth,
        ])
        .run(tauri::generate_context!())
        .expect("error while running UseDrive desktop shell");
}
