//! 第二/第三个窗口：小地图雷达（minimap.html）、大地图（index.html?bigmap=1）、
//! 资料库（library.html）。
//!
//! 渲染层文件本来就在，窗口参数照抄 Electron 版：
//!   - 大地图：整屏、无边框、置顶、不进任务栏、一失焦就关（这里只做关窗，焦点监听暂缓）
//!   - 小地图：透明、无边框、置顶、不进任务栏、点击穿透（按设置）
//!   - 资料库：普通窗口 1240x840

use crate::settings;
use crate::state::AppState;
use serde_json::{json, Value};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

/// 视图同步（主窗口 -> 雷达）：只在命令里存一下，转发给 mini
pub static VIEWPORT: Mutex<Option<Value>> = Mutex::new(None);

/// Ctrl+拖动时正在平移的基准点（物理像素）。None = 没有在拖。
static PAN: Mutex<Option<(i32, i32)>> = Mutex::new(None);

/// 雷达里两个"要恢复交互"的小区域（CSS 像素，渲染层上报）
static LOCK_RECT: Mutex<Option<(f64, f64, f64, f64)>> = Mutex::new(None);
static CENTER_RECT: Mutex<Option<(f64, f64, f64, f64)>> = Mutex::new(None);

/// 光标屏幕坐标（OCR 查价取区域用）
pub(crate) fn cursor_screen_pos() -> (i32, i32) {
    cursor_pos()
}

#[cfg(windows)]
fn cursor_pos() -> (i32, i32) {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let mut p = POINT { x: 0, y: 0 };
    unsafe {
        GetCursorPos(&mut p);
    }
    (p.x, p.y)
}

#[cfg(windows)]
pub(crate) fn key_down(vk: u16) -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    (unsafe { GetAsyncKeyState(vk as i32) } as u16 & 0x8000) != 0
}

#[cfg(windows)]
fn left_button_down() -> bool {
    key_down(windows_sys::Win32::UI::Input::KeyboardAndMouse::VK_LBUTTON)
}

#[cfg(windows)]
fn ctrl_down() -> bool {
    key_down(windows_sys::Win32::UI::Input::KeyboardAndMouse::VK_CONTROL)
}

#[cfg(not(windows))]
fn cursor_pos() -> (i32, i32) {
    (0, 0)
}
#[cfg(not(windows))]
fn left_button_down() -> bool {
    false
}
#[cfg(not(windows))]
fn ctrl_down() -> bool {
    false
}

fn primary_logical_size(app: &AppHandle) -> (f64, f64) {
    if let Ok(Some(m)) = app.primary_monitor() {
        let scale = m.scale_factor();
        return (
            m.size().width as f64 / scale,
            m.size().height as f64 / scale,
        );
    }
    (1920.0, 1080.0)
}

fn mini_size(app: &AppHandle) -> f64 {
    let st = app.state::<AppState>();
    let cfg = st.settings.lock().unwrap();
    cfg.get("miniSize")
        .and_then(|v| v.as_i64())
        .unwrap_or(220)
        .clamp(180, 560) as f64
}

fn click_through(app: &AppHandle) -> bool {
    let st = app.state::<AppState>();
    let cfg = st.settings.lock().unwrap();
    settings::b(&cfg, "miniClickThrough", true)
}

/// 显示器列表（设置页"小地图放在哪块屏"用）。字段对齐渲染层：
/// `{id, label, primary, w, h}` —— id 用系统设备名，label 是"显示器 N"。
pub fn displays(app: &AppHandle) -> Value {
    let primary_name = app
        .primary_monitor()
        .ok()
        .flatten()
        .and_then(|m| m.name().cloned());
    let mut out = Vec::new();
    if let Ok(list) = app.available_monitors() {
        for (i, m) in list.iter().enumerate() {
            let scale = m.scale_factor();
            let name = m.name().cloned().unwrap_or_else(|| format!("DISPLAY{}", i + 1));
            let primary = primary_name.as_deref() == Some(name.as_str());
            out.push(json!({
                "id": name,
                "label": format!("显示器 {}", i + 1),
                "primary": primary,
                "w": (m.size().width as f64 / scale).round() as i64,
                "h": (m.size().height as f64 / scale).round() as i64,
            }));
        }
    }
    Value::Array(out)
}

/// 设置里指定了"小地图放在某块屏"时，算那块屏右上角的落点（逻辑像素）。
/// 和 Electron 的 `defaultPos(size, workArea)` 一个意思：右上角留 48/96 的边距。
fn mini_display_pos(app: &AppHandle, size: f64) -> Option<(f64, f64)> {
    let want = {
        let st = app.state::<AppState>();
        let cfg = st.settings.lock().unwrap();
        cfg.get("miniDisplayId")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .filter(|s| !s.is_empty())
    }?;
    let list = app.available_monitors().ok()?;
    let m = list.iter().find(|m| {
        m.name().map(|n| n == &want).unwrap_or(false)
            || format!("{}", m.position().x) == want
    })?;
    let scale = m.scale_factor();
    let x = m.position().x as f64 / scale;
    let y = m.position().y as f64 / scale;
    let w = m.size().width as f64 / scale;
    Some((x + w - size - 48.0, y + 96.0))
}

/// 设置里换了"哪块屏"：把已经存在的雷达挪过去（没有窗口就什么都不用做）
pub fn apply_mini_display(app: &AppHandle) {
    let Some(w) = app.get_webview_window("mini") else {
        return;
    };
    let size = mini_size(app);
    if let Some((x, y)) = mini_display_pos(app, size) {
        let _ = w.set_position(tauri::LogicalPosition::new(x, y));
    }
}

/// 显示窗口但不抢焦点（Electron 版用 `showInactive()` 的理由见 main.js 的 startMiniWatchdog：
/// `show()` 会激活窗口，Windows 的输入法状态是按窗口记的，一激活就切成中文，
/// 回到游戏时游戏不会自己切回来 —— 玩家看到的是"地图冒出来的时候输入法变中文了"）。
#[cfg(windows)]
fn show_inactive(w: &WebviewWindow) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_SHOWNOACTIVATE};
    let Ok(hwnd) = w.hwnd() else { return false };
    unsafe {
        ShowWindow(hwnd.0 as *mut core::ffi::c_void, SW_SHOWNOACTIVATE);
    }
    true
}

#[cfg(not(windows))]
fn show_inactive(w: &WebviewWindow) -> bool {
    w.show().is_ok()
}

/// 建（或取）小地图窗口，并确保它是**看得见**的。
///
/// 早先窗口已存在时这里直接 `return`：可窗口可能只是被 `hide()` 过（局末自动收起、
/// 或者被 Windows 吞掉），于是"下一局开始自动打开"永远只写配置、窗口不回来
/// （用户 2026-12-20：「进入游戏对局不会自动打开」）。
pub fn ensure_mini(app: &AppHandle) -> Option<WebviewWindow> {
    if let Some(w) = app.get_webview_window("mini") {
        if !w.is_visible().unwrap_or(false) {
            if !show_inactive(&w) {
                let _ = w.show();
            }
            let _ = w.set_ignore_cursor_events(click_through(app));
            crate::commands::app_log(app, "[mini] 窗口已存在但被隐藏 -> 重新显示");
        }
        return Some(w);
    }
    let size = mini_size(app);
    let saved_pos = {
        let st = app.state::<AppState>();
        let cfg = st.settings.lock().unwrap();
        cfg.get("miniPos").cloned()
    };
    let (sw, _sh) = primary_logical_size(app);
    let (x, y) = if let Some((dx, dy)) = mini_display_pos(app, size) {
        (dx, dy)
    } else {
        (
            saved_pos
                .as_ref()
                .and_then(|p| p.get("x"))
                .and_then(|v| v.as_f64())
                .unwrap_or(sw - size - 48.0),
            saved_pos
                .as_ref()
                .and_then(|p| p.get("y"))
                .and_then(|v| v.as_f64())
                .unwrap_or(96.0),
        )
    };

    let win = WebviewWindowBuilder::new(app, "mini", WebviewUrl::App("minimap.html".into()))
        .title("小地图")
        .inner_size(size, size)
        .position(x, y)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(false)
        .visible(true)
        .build()
        .map_err(|e| eprintln!("[mini] 建窗失败：{e}"))
        .ok()?;
    let ct = click_through(app);
    let _ = win.set_ignore_cursor_events(ct);
    let _ = win.show();
    Some(win)
}

/// 显示/隐藏雷达，返回切换后的可见状态
pub fn toggle_mini(app: &AppHandle) -> bool {
    let win = app
        .get_webview_window("mini")
        .or_else(|| ensure_mini(app));
    let Some(win) = win else { return false };
    let visible = win.is_visible().unwrap_or(false);
    let next = !visible;
    if next {
        let _ = win.show();
        let _ = win.set_ignore_cursor_events(click_through(app));
    } else {
        let _ = win.hide();
    }
    // 记住开关（和 Electron 版一样写 miniVisible）
    {
        let st = app.state::<AppState>();
        let mut cfg = st.settings.lock().unwrap();
        cfg["miniVisible"] = json!(next);
        let snap = cfg.clone();
        let path = st.settings_path.clone();
        drop(cfg);
        settings::save_async(path, snap);
    }
    next
}

pub fn destroy_mini(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("mini") {
        let _ = w.close();
    }
}

/// 雷达看门狗（对应 Electron 版 main.js 的 `startMiniWatchdog`）：每秒看一眼，
/// "配置上写着开着（miniVisible）"却拿不到可见的窗口，就重建/拉回来。
///
/// 用户 2026-12-20：「小地图有时候会自己关掉」—— 原版就是靠这条兜底的
/// （`[mini-wd] 窗口不可见 -> showInactive 拉回来`），移植版一直没有，
/// 所以窗口一旦消失就只能靠手按 F6 才回得来。
/// 只认 miniVisible：F6 隐藏时配置会被写成 false，看门狗不会跟用户抢。
pub fn spawn_mini_watchdog(app: AppHandle) {
    std::thread::spawn(move || {
        let mut last_report = 0i64;
        loop {
            std::thread::sleep(Duration::from_millis(1000));
            let (want, radar_on) = {
                let st = app.state::<AppState>();
                let cfg = st.settings.lock().unwrap();
                (
                    settings::b(&cfg, "miniVisible", false),
                    settings::b(&cfg, "miniRadar", true),
                )
            };
            if !want || !radar_on {
                continue;
            }
            let missing = app.get_webview_window("mini").is_none();
            let hidden = app
                .get_webview_window("mini")
                .map(|w| !w.is_visible().unwrap_or(false))
                .unwrap_or(false);
            if !missing && !hidden {
                continue;
            }
            // 建窗/显示一直失败时别每秒刷一行：30 秒报一次就够了
            let now = crate::watch::now_ms();
            let report = now - last_report > 30_000;
            if missing {
                if report {
                    crate::commands::app_log(&app, "[mini-wd] 窗口不在了 -> 重建");
                }
                ensure_mini(&app);
            } else if let Some(w) = app.get_webview_window("mini") {
                if report {
                    crate::commands::app_log(&app, "[mini-wd] 窗口不可见 -> 拉回来");
                }
                if !show_inactive(&w) {
                    let _ = w.show();
                }
                let _ = w.set_ignore_cursor_events(click_through(&app));
            }
            if report {
                last_report = now;
            }
        }
    });
}

/// 建（或取）大地图窗口（整屏）
pub fn ensure_bigmap(app: &AppHandle) -> Option<WebviewWindow> {
    if let Some(w) = app.get_webview_window("bigmap") {
        let _ = w.show();
        let _ = w.set_focus();
        return Some(w);
    }
    let (w, h) = primary_logical_size(app);
    let win = WebviewWindowBuilder::new(app, "bigmap", WebviewUrl::App("index.html?bigmap=1".into()))
        .title("大地图")
        .inner_size(w, h)
        .position(0.0, 0.0)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(false)
        .build()
        .map_err(|e| eprintln!("[bigmap] 建窗失败：{e}"))
        .ok()?;
    let _ = win.set_focus();
    Some(win)
}

pub fn toggle_bigmap(app: &AppHandle) -> bool {
    if let Some(w) = app.get_webview_window("bigmap") {
        let visible = w.is_visible().unwrap_or(false);
        if visible {
            if bigmap_resident(app) {
                let _ = w.hide();
            } else {
                let _ = w.close();
            }
            false
        } else {
            let _ = w.show();
            let _ = w.set_focus();
            true
        }
    } else {
        ensure_bigmap(app).is_some()
    }
}

/// 大地图"常驻内存"（设置里默认关）：开着时关窗只 hide，下次开图省掉 WebView 重建
/// （原版 Electron 的 bigmapResident，占约 200 MB，换来"秒开"）
pub fn bigmap_resident(app: &AppHandle) -> bool {
    let st = app.state::<AppState>();
    let cfg = st.settings.lock().unwrap();
    settings::b(&cfg, "bigmapResident", false)
}

pub fn close_bigmap(app: &AppHandle) -> bool {
    if let Some(w) = app.get_webview_window("bigmap") {
        if bigmap_resident(app) {
            let _ = w.hide();
        } else {
            let _ = w.close();
        }
    }
    false
}

/// 资料库窗口；已有窗口就前置，并把「跳转到某个页签」发过去
pub fn open_library(app: &AppHandle, opts: &Value) -> bool {
    if let Some(w) = app.get_webview_window("library") {
        let _ = w.show();
        let _ = w.set_focus();
        if opts.get("tab").and_then(|v| v.as_str()).is_some()
            || opts.get("id").and_then(|v| v.as_str()).is_some()
            || opts.get("q").and_then(|v| v.as_str()).is_some()
        {
            let _ = app.emit_to("library", "library:goto", opts.clone());
        }
        return true;
    }
    let built = WebviewWindowBuilder::new(app, "library", WebviewUrl::App("library.html".into()))
        .title("塔科夫资料库")
        .inner_size(1240.0, 840.0)
        .min_inner_size(940.0, 600.0)
        .build();
    match built {
        Ok(w) => {
            let _ = w.set_focus();
            if let Some(tab) = opts.get("tab").filter(|v| !v.is_null()) {
                let _ = app.emit_to("library", "library:goto", json!({ "tab": tab }));
            }
            true
        }
        Err(e) => {
            eprintln!("[library] 建窗失败：{e}");
            false
        }
    }
}

/// 雷达尺寸（Alt+滚轮 / = - 键）：增量 20px，夹在 180~560
pub fn resize_mini_by(app: &AppHandle, delta_y: f64) -> f64 {
    let cur = mini_size(app);
    let step = if delta_y > 0.0 { -20.0 } else { 20.0 };
    let next = (cur + step).clamp(180.0, 560.0);
    if let Some(w) = app.get_webview_window("mini") {
        let _ = w.set_size(tauri::LogicalSize::new(next, next));
    }
    {
        let st = app.state::<AppState>();
        let mut cfg = st.settings.lock().unwrap();
        cfg["miniSize"] = json!(next);
        let snap = cfg.clone();
        let path = st.settings_path.clone();
        drop(cfg);
        settings::save_async(path, snap);
    }
    next
}

pub fn set_mini_size(app: &AppHandle, size: f64) {
    let next = size.clamp(180.0, 560.0);
    if let Some(w) = app.get_webview_window("mini") {
        let _ = w.set_size(tauri::LogicalSize::new(next, next));
    }
}

/// 把主窗口的视野同步给雷达
pub fn sync_viewport(app: &AppHandle, viewport: Value) {
    if let Ok(mut g) = VIEWPORT.lock() {
        *g = Some(viewport.clone());
    }
    let _ = app.emit_to("mini", "viewport:sync", viewport);
}

pub fn mini_status(app: &AppHandle) -> Value {
    match app.get_webview_window("mini") {
        Some(w) => json!({
            "exists": true,
            "visible": w.is_visible().unwrap_or(false),
        }),
        None => json!({ "exists": false, "visible": false }),
    }
}

// ---------------------------------------------------------------------------
// 雷达内的 Ctrl+拖动平移：主进程轮询真实光标后推给渲染层
// ---------------------------------------------------------------------------

/// 开始平移：返回按下时的光标基准点（渲染层拿它算 Delta）
pub fn start_pan(app: &AppHandle) -> Value {
    let (x, y) = cursor_pos();
    if let Ok(mut g) = PAN.lock() {
        *g = Some((x, y));
    }
    let _ = app.emit_to("mini", "mini:pan-begin", json!({ "x": x, "y": y }));
    json!({ "x": x, "y": y })
}

pub fn end_pan(app: &AppHandle) {
    let was = PAN.lock().map(|mut g| g.take()).ok().flatten();
    if was.is_some() {
        let _ = app.emit_to("mini", "mini:pan-end", json!({}));
    }
}

pub fn ctrl_state() -> Value {
    json!({ "ctrl": ctrl_down() })
}

/// 12ms 轮询：松开左键就结束；拖动过程中持续推绝对坐标
pub fn spawn_pan_poller(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(12));
        let active = PAN.lock().map(|g| g.is_some()).unwrap_or(false);
        if !active {
            continue;
        }
        if !left_button_down() {
            if let Ok(mut g) = PAN.lock() {
                *g = None;
            }
            let _ = app.emit_to("mini", "mini:pan-end", json!({}));
            continue;
        }
        let (x, y) = cursor_pos();
        let _ = app.emit_to("mini", "mini:pan", json!({ "x": x, "y": y }));
    });
}

fn rect_of(v: &Value) -> Option<(f64, f64, f64, f64)> {
    let x = v.get("x")?.as_f64()?;
    let y = v.get("y")?.as_f64()?;
    let w = v.get("w")?.as_f64()?;
    let h = v.get("h")?.as_f64()?;
    if w <= 0.0 || h <= 0.0 {
        return None;
    }
    Some((x, y, w, h))
}

pub fn set_lock_rect(v: &Value) {
    if let Some(r) = rect_of(v) {
        *LOCK_RECT.lock().unwrap() = Some(r);
        eprintln!("[mini] 解锁小条矩形 = {r:?}（CSS px）");
    }
}

pub fn set_center_rect(v: &Value) {
    if let Some(r) = rect_of(v) {
        *CENTER_RECT.lock().unwrap() = Some(r);
    }
}

/// 雷达窗口的物理矩形（left, top, right, bottom）
fn mini_physical_rect(app: &AppHandle) -> Option<(f64, f64, f64, f64, f64)> {
    let w = app.get_webview_window("mini")?;
    if !w.is_visible().unwrap_or(false) {
        return None;
    }
    let pos = w.outer_position().ok()?;
    let size = w.inner_size().ok()?;
    let scale = w.scale_factor().ok()?;
    Some((
        pos.x as f64,
        pos.y as f64,
        pos.x as f64 + size.width as f64,
        pos.y as f64 + size.height as f64,
        scale,
    ))
}

fn hit_css(cursor: (i32, i32), rect: (f64, f64, f64, f64), win: (f64, f64, f64, f64, f64)) -> bool {
    let (cx, cy) = (cursor.0 as f64, cursor.1 as f64);
    let (rx, ry, rw, rh) = rect;
    let (l, t, _, _, scale) = win;
    let x0 = l + rx * scale;
    let y0 = t + ry * scale;
    cx >= x0 && cx <= x0 + rw * scale && cy >= y0 && cy <= y0 + rh * scale
}

/// 雷达"解锁小条"的区域命中测试：
/// 整窗穿透时，只有光标落在小条/中心按钮上才临时恢复交互，其余仍然点不着。
pub fn spawn_input_poller(app: AppHandle) {
    std::thread::spawn(move || {
        let mut last_bar = false;
        let mut last_near = false;
        let mut last_ignore: Option<bool> = None;
        loop {
            std::thread::sleep(Duration::from_millis(16));
            let Some(win) = mini_physical_rect(&app) else {
                continue;
            };
            let click_through = {
                let st = app.state::<AppState>();
                let cfg = st.settings.lock().unwrap();
                settings::b(&cfg, "miniClickThrough", true)
            };
            let cursor = cursor_pos();
            let (l, t, r, b, _) = win;
            let near = (cursor.0 as f64) >= l
                && (cursor.0 as f64) <= r
                && (cursor.1 as f64) >= t
                && (cursor.1 as f64) <= b;
            let bar = LOCK_RECT
                .lock()
                .map(|g| g.map(|rc| hit_css(cursor, rc, win)).unwrap_or(false))
                .unwrap_or(false)
                || CENTER_RECT
                    .lock()
                    .map(|g| g.map(|rc| hit_css(cursor, rc, win)).unwrap_or(false))
                    .unwrap_or(false);

            if click_through {
                let want_ignore = !bar;
                if last_ignore != Some(want_ignore) {
                    if let Some(w) = app.get_webview_window("mini") {
                        let _ = w.set_ignore_cursor_events(want_ignore);
                    }
                    last_ignore = Some(want_ignore);
                }
            } else if last_ignore != Some(false) {
                if let Some(w) = app.get_webview_window("mini") {
                    let _ = w.set_ignore_cursor_events(false);
                }
                last_ignore = Some(false);
            }

            if bar != last_bar || near != last_near {
                last_bar = bar;
                last_near = near;
                let _ = app.emit_to("mini", "mini:lock-hot", json!({ "near": near, "onBar": bar }));
                eprintln!("[mini] lock-hot near={near} onBar={bar} (clickThrough={click_through})");
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Alt+滚轮缩放雷达：全局低级鼠标钩子（WH_MOUSE_LL）
// ---------------------------------------------------------------------------

#[cfg(windows)]
static HOOK_APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();

#[cfg(windows)]
fn mini_window_rect(app: &AppHandle) -> Option<(i32, i32, i32, i32)> {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetWindowRect;
    let win = app.get_webview_window("mini")?;
    let hwnd = win.hwnd().ok()?;
    let mut r = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    let ok = unsafe { GetWindowRect(hwnd.0 as *mut core::ffi::c_void, &mut r) };
    if ok == 0 {
        None
    } else {
        Some((r.left, r.top, r.right, r.bottom))
    }
}

#[cfg(windows)]
unsafe extern "system" fn mouse_hook(code: i32, wparam: usize, lparam: isize) -> isize {    use windows_sys::Win32::UI::Input::KeyboardAndMouse::VK_MENU;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, MSLLHOOKSTRUCT, WM_MOUSEWHEEL,
    };
    if code >= 0 && wparam as u32 == WM_MOUSEWHEEL {
        let info = &*(lparam as *const MSLLHOOKSTRUCT);
        let alt = key_down(VK_MENU);
        if alt {
            if let Some(app) = HOOK_APP.get() {
                if let Some((l, t, r, b)) = mini_window_rect(app) {
                    let (x, y) = (info.pt.x, info.pt.y);
                    if x >= l && x <= r && y >= t && y <= b {
                        // mouseData 高 16 位是带符号的滚轮增量（120 的倍数）
                        let delta = (info.mouseData >> 16) as u16 as i16;
                        resize_mini_by(app, delta as f64);
                        return 1; // 吞掉，别让游戏/其他窗口再收到
                    }
                }
            }
        }
    }
    CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam)
}

/// 单字母热键 -> 虚拟键码（只认一个字母/数字，`M` -> 0x4D）
pub fn single_letter_vk(accel: &str) -> Option<u32> {
    let a = accel.trim();
    let mut it = a.chars();
    let c = it.next()?;
    if it.next().is_some() {
        return None;
    }
    let c = c.to_ascii_uppercase();
    if c.is_ascii_alphanumeric() {
        Some(c as u32)
    } else {
        None
    }
}

/// 前台窗口是不是塔科夫。单字母热键只在这种情况下抢，避免在聊天框里打不出 M。
#[cfg(windows)]
pub(crate) fn foreground_is_game() -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_null() {
            return false;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 {
            return false;
        }
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            return false;
        }
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut len);
        CloseHandle(h);
        if ok == 0 {
            return false;
        }
        let name = String::from_utf16_lossy(&buf[..len as usize]).to_ascii_lowercase();
        name.contains("escapefromtarkov")
    }
}

#[cfg(not(windows))]
pub(crate) fn foreground_is_game() -> bool {
    false
}

/// 键盘钩子：游戏在前台时接管单字母热键（Electron 版靠"鼠标锁定"判定，这里用前台进程近似）
#[cfg(windows)]
unsafe extern "system" fn keyboard_hook(code: i32, wparam: usize, lparam: isize) -> isize {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, KBDLLHOOKSTRUCT, WM_KEYDOWN, WM_SYSKEYDOWN,
    };
    if code >= 0 && (wparam as u32 == WM_KEYDOWN || wparam as u32 == WM_SYSKEYDOWN) {
        if let Some(app) = HOOK_APP.get() {
            let kb = &*(lparam as *const KBDLLHOOKSTRUCT);
            let vk = kb.vkCode;
            let cfg = app
                .state::<AppState>()
                .settings
                .lock()
                .map(|g| g.clone())
                .unwrap_or_else(|_| serde_json::json!({}));
            if foreground_is_game() {
                if single_letter_vk(settings::s(&cfg, "bigMapHotkey")) == Some(vk) {
                    toggle_bigmap(app);
                    return 1;
                }
                if single_letter_vk(settings::s(&cfg, "miniHotkey")) == Some(vk) {
                    toggle_mini(app);
                    return 1;
                }
                if settings::b(&cfg, "miniSizeHotkeys", false) {
                    if single_letter_vk(settings::s(&cfg, "miniSizeUpHotkey")) == Some(vk) {
                        resize_mini_by(app, -120.0);
                        return 1;
                    }
                    if single_letter_vk(settings::s(&cfg, "miniSizeDownHotkey")) == Some(vk) {
                        resize_mini_by(app, 120.0);
                        return 1;
                    }
                }
            }
        }
    }
    CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam)
}

/// 装全局滚轮钩子（钩子必须有消息循环，所以单开一个线程）
pub fn spawn_wheel_hook(app: AppHandle) {
    #[cfg(windows)]
    {
        let _ = HOOK_APP.set(app);
        std::thread::spawn(|| unsafe {
            use windows_sys::Win32::UI::WindowsAndMessaging::{
                DispatchMessageW, GetMessageW, SetWindowsHookExW, TranslateMessage, MSG,
                WH_KEYBOARD_LL, WH_MOUSE_LL,
            };
            let hook = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook), std::ptr::null_mut(), 0);
            if hook.is_null() {
                eprintln!("[wheel] 安装全局滚轮钩子失败（Alt+滚轮缩放不可用）");
            }
            // 单字母热键（M 这类）走键盘钩子 + 前台进程判定
            let khook =
                SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook), std::ptr::null_mut(), 0);
            if khook.is_null() {
                eprintln!("[hotkey] 键盘钩子安装失败（单字母热键只在游戏前台生效，不可用）");
            }
            let mut msg: MSG = std::mem::zeroed();
            while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        });
    }
    #[cfg(not(windows))]
    {
        let _ = app;
    }
}
