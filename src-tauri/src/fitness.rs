//! 自动健身宏：按住热键 0.5 秒 → 先按一次 F → 再按固定节奏点 15 次鼠标左键。
//!
//! 对应 Electron 版的 `src/fitness-macro.js`（纯流程）+ `main.js` 3122~3361 行（触发/取消）：
//! 那边靠 uiohook 收 keydown 判"按住"，再启一个 PowerShell 按键助手做注入。移植到 Rust 后
//! 这两件事都省了 —— 热键/取消键用 `GetAsyncKeyState` 轮询（只读物理键状态，不改系统状态），
//! 注入直接调 user32 的 `keybd_event` / `mouse_event`（和 `autoshot.rs` 同一条通道）。
//!
//! **这些阈值都是用户在原版里踩出来的，别"优化"：**
//!   - 按住 500ms 才触发（用户 2026-11-17：「双击 F9 不灵敏，改成按住 F9 半秒」）；
//!   - 鼠标移动取消阈值 300px（用户 2026-12-07）：原来 20px，而第一段延迟就有 2450ms，
//!     手搭在鼠标上、高 DPI、游戏里轻微抖动都能挪过 20px，宏在第一次点击前就自己中止，
//!     日志里全是「中止：鼠标移动超过 20px」，用户看到的就是"按了完全没反应"；
//!   - Esc 取消（用户 2026-12-07：「如果按下了 esc，健身宏应该取消」）；
//!   - F 键走**扫描码**（见 `press_f` 的注释）。
//!
//! 安全边界（和原版一致，别扩大）：只有塔科夫在前台时才动；只发 OS 级合成按键，
//! 不注入游戏进程、不读写游戏内存；默认关。

use crate::settings;
use crate::state::AppState;
use serde_json::{json, Value};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

/// 15 个毫秒延迟：第 1 次点击前等 2450ms，之后每项都是"上一次点击完 → 这一次点击前"的间隔。
/// 用户 2026-11-17 实测给的节奏，改一个数就是另一个人的手感，所以能调但不要"顺手优化"。
pub const FITNESS_MACRO_DELAYS: [u64; 15] = [
    2450, 1550, 1650, 1750, 1780, 1710, 1750, 1670, 1685, 1605, 1530, 1480, 1493, 1442, 1438,
];

const DEFAULT_HOTKEY: &str = "F9";
const MIN_DELAY_MS: f64 = 0.0;
const MAX_DELAY_MS: f64 = 60_000.0;
/// 按住多久算"想触发"（用户要求半秒）
const HOLD_MS: u64 = 500;
/// 运行中鼠标相对起点移动超过这么多像素就中止
const MOVE_CANCEL_PX: f64 = 300.0;
/// 轮询间隔：太勤会白烧 CPU（GetAsyncKeyState 不贵，但没必要 10ms 一次），太慢取消不及时
const POLL_MS: u64 = 100;
/// 等待延迟时的检查步长：不能等到整段延迟走完再查，单个延迟有 2.4 秒，
/// 等完再查已经点下去了（Electron 原注）
const WAIT_SLICE_MS: u64 = 50;
/// 取消键：Escape（用虚拟键码，游戏走 Raw Input，低级钩子在游戏里收不到按键）
const ESC_VK: u16 = 0x1b;
/// F 键的扫描码（`KEYEVENTF_SCANCODE` 模式下只认这个，理由见 `press_f`）
const F_SCAN: u8 = 0x21;

const WARN_SINGLE: &str = "健身宏只支持单键（如 F9），已回退 F9";

const CANCEL_ESC: &str = "按下了 Esc";
const CANCEL_MOVE: &str = "鼠标移动超过 300px";
const CANCEL_REHOLD: &str = "再次按住热键";
const CANCEL_STOP: &str = "已停止";

// ---------------------------------------------------------------------------
// 纯函数：延迟清洗 / 热键解析 / 位移判定（单测都打在这里，绝不真发按键）
// ---------------------------------------------------------------------------

/// 把设置里的延迟数组清洗成 15 个 0~60000 的整数；不合法就整组回默认。
///
/// 为什么"整组回默认"而不是"哪项坏就换哪项"：这份值来自设置页「更改延迟」弹窗，
/// 也可能被人手改 settings.json（字符串、负数、14 项、30 项）。半新半旧的节奏比默认值
/// 更危险 —— 用户以为自己在跑自己那份，实际混进了 2450。
pub fn normalize_delays(input: Option<&Value>) -> Vec<u64> {
    let Some(Value::Array(arr)) = input else {
        return FITNESS_MACRO_DELAYS.to_vec();
    };
    if arr.len() != FITNESS_MACRO_DELAYS.len() {
        return FITNESS_MACRO_DELAYS.to_vec();
    }
    let mut out = Vec::with_capacity(arr.len());
    for v in arr {
        let Some(n) = json_number(v) else {
            return FITNESS_MACRO_DELAYS.to_vec();
        };
        out.push(n.clamp(MIN_DELAY_MS, MAX_DELAY_MS).round() as u64);
    }
    out
}

/// JSON 里的数值：数字照收，字符串也试着解析（Electron 的 `Number(v)` 就认 `"1500"`，
/// 手改配置的人经常给字符串）。NaN/Infinity 一律当不合法 —— `as u64` 会把它们变成 0。
fn json_number(v: &Value) -> Option<f64> {
    let n = match v {
        Value::Number(n) => n.as_f64()?,
        Value::String(s) => s.trim().parse::<f64>().ok()?,
        _ => return None,
    };
    if n.is_finite() {
        Some(n)
    } else {
        None
    }
}

/// 归一化健身宏热键，返回（写法, 建议文案）。
///
/// 只接受**单键**：按住检测靠轮询一把虚拟键码，组合键既没法"按住"（修饰键得一直压着），
/// 也会和游戏/系统热键打架。带 `+` 的一律回退 F9 并给一句建议 —— 和 Electron
/// `applyFitnessMacroHotkey` 的行为一致（那边是 `fitnessHoldKeycode` 返回 null 就回退）。
pub fn normalize_hotkey(raw: &str) -> (String, Option<&'static str>) {
    let parts: Vec<&str> = raw.split('+').map(|p| p.trim()).filter(|p| !p.is_empty()).collect();
    if parts.len() == 1 {
        if let Some(name) = canonical_key(parts[0]) {
            return (name, None);
        }
        // 空串（配置里压根没这个键）直接进默认，不算"用户填错了"，不唠叨
        if !parts[0].is_empty() {
            return (DEFAULT_HOTKEY.to_string(), Some(WARN_SINGLE));
        }
    } else if !parts.is_empty() {
        return (DEFAULT_HOTKEY.to_string(), Some(WARN_SINGLE));
    }
    (DEFAULT_HOTKEY.to_string(), None)
}

/// 单个键名 → 统一写法（`f9`→`F9`、`esc`→`Escape`、`q`→`Q`）；认不出返回 None。
/// 绝不猜一个"差不多"的键出来 —— 猜错了就是"按住没反应"，比报错更难查。
fn canonical_key(raw: &str) -> Option<String> {
    let s: String = raw.chars().filter(|c| !c.is_whitespace()).collect();
    if s.is_empty() {
        return None;
    }
    let lower = s.to_ascii_lowercase();
    let named = match lower.as_str() {
        "esc" => Some("Escape"),
        "enter" | "return" => Some("Enter"),
        "space" | "spacebar" => Some("Space"),
        "tab" => Some("Tab"),
        "backspace" => Some("Backspace"),
        "ins" | "insert" => Some("Insert"),
        "del" | "delete" => Some("Delete"),
        "home" => Some("Home"),
        "end" => Some("End"),
        "pageup" | "pgup" => Some("PageUp"),
        "pagedown" | "pgdn" => Some("PageDown"),
        "up" => Some("Up"),
        "down" => Some("Down"),
        "left" => Some("Left"),
        "right" => Some("Right"),
        "printscreen" | "prtsc" | "print" => Some("PrintScreen"),
        "capslock" => Some("CapsLock"),
        _ => None,
    };
    if let Some(n) = named {
        return Some(n.to_string());
    }
    let mut it = s.chars();
    if let (Some(c), None) = (it.next(), it.next()) {
        if c.is_ascii_alphabetic() {
            return Some(c.to_ascii_uppercase().to_string());
        }
        if c.is_ascii_digit() {
            return Some(c.to_string());
        }
        return None; // 标点不做：单键标点在游戏里基本都有用途
    }
    if let Some(rest) = lower.strip_prefix('f') {
        if let Ok(n) = rest.parse::<u32>() {
            if (1..=12).contains(&n) {
                return Some(format!("F{n}"));
            }
        }
    }
    if let Some(rest) = lower.strip_prefix("num") {
        if rest.len() == 1 && rest.chars().all(|c| c.is_ascii_digit()) {
            return Some(format!("Numpad{rest}"));
        }
    }
    None
}

/// 统一写法 → `GetAsyncKeyState` 用的虚拟键码；认不出返回 None。
fn hotkey_vk(accel: &str) -> Option<u16> {
    let a = accel.trim();
    let mut it = a.chars();
    if let (Some(c), None) = (it.next(), it.next()) {
        // 虚拟键码就是 ASCII：'A'=0x41、'1'=0x31
        if c.is_ascii_uppercase() || c.is_ascii_digit() {
            return Some(c as u16);
        }
        return None;
    }
    if let Some(rest) = a.strip_prefix('F') {
        if let Ok(n) = rest.parse::<u16>() {
            if (1..=12).contains(&n) {
                return Some(0x6f + n);
            }
        }
    }
    if let Some(rest) = a.strip_prefix("Numpad") {
        if let Ok(d) = rest.parse::<u16>() {
            if rest.len() == 1 {
                return Some(0x60 + d);
            }
        }
    }
    match a {
        "Space" => Some(0x20),
        "Enter" => Some(0x0d),
        "Escape" => Some(0x1b),
        "Tab" => Some(0x09),
        "Backspace" => Some(0x08),
        "Insert" => Some(0x2d),
        "Delete" => Some(0x2e),
        "Home" => Some(0x24),
        "End" => Some(0x23),
        "PageUp" => Some(0x21),
        "PageDown" => Some(0x22),
        "Up" => Some(0x26),
        "Down" => Some(0x28),
        "Left" => Some(0x25),
        "Right" => Some(0x27),
        "PrintScreen" => Some(0x2c),
        "CapsLock" => Some(0x14),
        _ => None,
    }
}

/// 光标是否已经离开起点太远（宏运行中用来判"人真的去动鼠标了"）。
/// 用欧氏距离而不是单轴差值：斜着挪 300px 才是真的挪了 300px。
fn moved_too_far(start: (i32, i32), now: (i32, i32)) -> bool {
    let dx = (now.0 - start.0) as f64;
    let dy = (now.1 - start.1) as f64;
    (dx * dx + dy * dy).sqrt() > MOVE_CANCEL_PX
}

// ---------------------------------------------------------------------------
// 运行状态
// ---------------------------------------------------------------------------

struct Cfg {
    enabled: bool,
    accel: String,
    vk: u16,
    delays: Vec<u64>,
}

struct Rt {
    cfg: Cfg,
    /// 宏线程还活着（不重入的唯一判据）
    running: bool,
    /// 要求中止的原因：由宏线程在下次检查时取走并写日志（统一一处写，才知道为什么中止）
    cancel: Option<&'static str>,
}

fn rt() -> MutexGuard<'static, Rt> {
    static RT: OnceLock<Mutex<Rt>> = OnceLock::new();
    RT.get_or_init(|| {
        Mutex::new(Rt {
            cfg: Cfg {
                enabled: false,
                accel: DEFAULT_HOTKEY.to_string(),
                vk: 0x78, // F9
                delays: FITNESS_MACRO_DELAYS.to_vec(),
            },
            running: false,
            cancel: None,
        })
    })
    .lock()
    .unwrap()
}

fn log(app: &AppHandle, msg: &str) {
    crate::commands::app_log(app, &format!("[fitness] {msg}"));
}

fn request_cancel(reason: &'static str) {
    let mut g = rt();
    if g.running {
        g.cancel = Some(reason);
    }
}

fn read_cfg(app: &AppHandle) -> Cfg {
    let (enabled, raw, delays) = {
        let st = app.state::<AppState>();
        let cfg = st.settings.lock().unwrap();
        (
            settings::b(&cfg, "fitnessMacroEnabled", false),
            settings::s(&cfg, "fitnessMacroHotkey").to_string(),
            normalize_delays(cfg.get("fitnessMacroDelays")),
        )
    };
    let (accel, _) = normalize_hotkey(&raw);
    let vk = hotkey_vk(&accel).unwrap_or(0x78);
    Cfg { enabled, accel, vk, delays }
}

// ---------------------------------------------------------------------------
// 按键注入（Windows）
// ---------------------------------------------------------------------------

/// 按一下 F。
///
/// 为什么用 `KEYEVENTF_SCANCODE`（vk 传 0）：游戏走 Raw Input，只认扫描码；
/// `autoshot.rs` 的 `FKEY_SCAN` 注释里记过这个坑（2026-12-07：字母全填 0，
/// 游戏里一点反应都没有，日志还全是 ok）。F 的扫描码 0x21 与那边 LETTER_SCAN[5] 同源。
#[cfg(windows)]
fn press_f() -> &'static str {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        keybd_event, KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE,
    };
    unsafe {
        keybd_event(0, F_SCAN, KEYEVENTF_SCANCODE, 0);
        std::thread::sleep(Duration::from_millis(30));
        keybd_event(0, F_SCAN, KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP, 0);
    }
    "ok"
}

#[cfg(not(windows))]
fn press_f() -> &'static str {
    "err"
}

/// 点一次鼠标左键。按下与抬起之间留 30ms —— 游戏里 0 间隔的 down/up 偶尔被当成抖动吞掉。
#[cfg(windows)]
fn left_click() -> &'static str {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        mouse_event, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
    };
    unsafe {
        mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0);
        std::thread::sleep(Duration::from_millis(30));
        mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0);
    }
    "ok"
}

#[cfg(not(windows))]
fn left_click() -> &'static str {
    "err"
}

// ---------------------------------------------------------------------------
// 轮询 / 宏执行
// ---------------------------------------------------------------------------

#[cfg(windows)]
fn hotkey_down(vk: u16) -> bool {
    crate::windows::key_down(vk)
}

#[cfg(not(windows))]
fn hotkey_down(_vk: u16) -> bool {
    false
}

/// 等 ms 毫秒，同时每 50ms 看一眼"要不要中止"。
/// 返回 Some(原因) = 中止；None = 时间到了可以继续。
fn wait_with_cancel(ms: u64, start: (i32, i32)) -> Option<&'static str> {
    let t0 = Instant::now();
    loop {
        if let Some(reason) = rt().cancel {
            return Some(reason);
        }
        if moved_too_far(start, crate::windows::cursor_screen_pos()) {
            return Some(CANCEL_MOVE);
        }
        if t0.elapsed() >= Duration::from_millis(ms) {
            return None;
        }
        std::thread::sleep(Duration::from_millis(WAIT_SLICE_MS));
    }
}

/// 宏本体：按 F → 按 delays 依次等 + 点左键。日志文案照抄 Electron 版。
fn run_macro(app: &AppHandle, delays: &[u64]) {
    // 游戏不在前台就整段不跑，免得在桌面/浏览器里乱点
    if !crate::windows::foreground_is_game() {
        log(app, "游戏不在前台，忽略本次触发");
        return;
    }
    // 起点要在按 F 之前取：F 之后人可能已经开始动了，从那时算等于放水
    let start = crate::windows::cursor_screen_pos();
    log(app, &format!("开始：按 F + {} 次左键", delays.len()));

    let r = press_f();
    log(app, &format!("按 F → {r}"));
    if r != "ok" {
        log(app, &format!("按 F 失败（{r}），宏中止"));
        log(app, "中止");
        return;
    }

    for (i, ms) in delays.iter().enumerate() {
        if let Some(reason) = wait_with_cancel(*ms, start) {
            log(app, &format!("中止：{reason}"));
            return;
        }
        let r = left_click();
        // 每一步都记（用户 2026-12-07：「其实没开始」）——
        // 原来只在失败时记，导致"F 到底按出去没有"完全查不到，只能靠猜。
        log(app, &format!("左键 → {r}"));
        if r != "ok" {
            log(app, &format!("第 {}/{} 次左键失败（{r}），宏中止", i + 1, delays.len()));
            log(app, "中止");
            return;
        }
    }
    log(app, "完成");
}

fn start_macro(app: &AppHandle) {
    let delays = {
        let mut g = rt();
        if g.running {
            return; // 不重入
        }
        g.running = true;
        g.cancel = None;
        g.cfg.delays.clone()
    };
    let app = app.clone();
    // 宏必须另起线程：轮询线程要继续盯着 Esc / 热键，否则运行期间取消不掉
    std::thread::spawn(move || {
        run_macro(&app, &delays);
        let mut g = rt();
        g.running = false;
        g.cancel = None;
    });
}

/// 起后台线程：每 100ms 轮询一次热键按住状态（setup 里调一次）。
#[allow(dead_code)]
pub fn spawn(app: AppHandle) {
    std::thread::spawn(move || {
        let mut hold_since: Option<Instant> = None;
        // 本次按住已经触发/取消过一次：松开前不再响应，否则一直压着 F9 会连环触发
        let mut latched = false;
        let mut esc_latched = false;
        loop {
            std::thread::sleep(Duration::from_millis(POLL_MS));
            let (enabled, vk, running) = {
                let g = rt();
                (g.cfg.enabled, g.cfg.vk, g.running)
            };

            // Esc：宏运行中取消；"按住待触发"期间也要掐掉（按住 F9 又按 Esc，不该再启动）
            let esc = hotkey_down(ESC_VK);
            if esc && !esc_latched {
                esc_latched = true;
                if running {
                    request_cancel(CANCEL_ESC); // 日志由宏线程统一写
                } else if hold_since.take().is_some() {
                    latched = true;
                    log(&app, "Esc：取消待触发的按住");
                }
            } else if !esc {
                esc_latched = false;
            }

            if !enabled {
                hold_since = None;
                latched = false;
                continue;
            }

            if !hotkey_down(vk) {
                hold_since = None;
                latched = false;
                continue;
            }
            if latched {
                continue;
            }
            let now = Instant::now();
            let since = *hold_since.get_or_insert(now);
            if now.duration_since(since) < Duration::from_millis(HOLD_MS) {
                continue;
            }
            latched = true;
            if running {
                // 宏运行中再按住 = 想停（用户 2026-12-07 追加的行为）
                request_cancel(CANCEL_REHOLD);
            } else {
                start_macro(&app);
            }
        }
    });
}

/// 配置变（enabled / hotkey / delays）时调用：中止正在跑的宏、重读配置、回报注册结果。
#[allow(dead_code)]
pub fn apply(app: &AppHandle) {
    let cfg = read_cfg(app);
    let (enabled, accel) = (cfg.enabled, cfg.accel.clone());
    {
        let mut g = rt();
        g.cfg = cfg;
        if g.running {
            // 改设置 = 换了一套节奏/键，跑到一半的那次按旧节奏继续只会更乱
            g.cancel = Some(CANCEL_STOP);
        }
    }
    log(
        app,
        &format!("配置：{} · 键 {accel}", if enabled { "已开启" } else { "已关闭" }),
    );
    publish_state(app);
}

/// 把热键注册结果写进 `state.fitnessMacroHotkey`，形状和渲染层 `renderHotkeyHint` 一致。
/// 关闭时写 `ok:false + disabled:true`（和 Electron main.js 3351-3356 一致）：
/// 设置页那句「健身宏已关闭：启用后才会注册」就是看 disabled 的。
#[allow(dead_code)]
pub fn publish_state(app: &AppHandle) {
    let (enabled, raw) = {
        let st = app.state::<AppState>();
        let cfg = st.settings.lock().unwrap();
        (
            settings::b(&cfg, "fitnessMacroEnabled", false),
            settings::s(&cfg, "fitnessMacroHotkey").to_string(),
        )
    };
    let (accel, warn) = normalize_hotkey(&raw);
    let warn = warn.map(Value::from).unwrap_or(Value::Null);
    let info = if enabled {
        json!({
            "label": "自动健身宏",
            "accel": accel,
            "ok": true,
            "error": Value::Null,
            "active": accel,
            "warn": warn,
            "disabled": false,
        })
    } else {
        json!({
            "label": "自动健身宏",
            "accel": accel,
            "ok": false,
            "error": Value::Null,
            "active": Value::Null,
            "warn": warn,
            "disabled": true,
        })
    };
    crate::state::update(app, json!({ "fitnessMacroHotkey": info }));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fifteen(v: i64) -> Vec<Value> {
        (0..FITNESS_MACRO_DELAYS.len()).map(|_| json!(v)).collect()
    }

    #[test]
    fn delays_fall_back_as_a_whole_group() {
        let def = FITNESS_MACRO_DELAYS.to_vec();
        assert_eq!(normalize_delays(None), def);
        assert_eq!(normalize_delays(Some(&json!("不是数组"))), def);
        assert_eq!(normalize_delays(Some(&json!([2450, 1550]))), def); // 长度不对
        assert_eq!(
            normalize_delays(Some(&Value::Array(fifteen(1700)))),
            vec![1700; 15]
        );
    }

    #[test]
    fn delays_are_clamped_and_rounded() {
        let def = FITNESS_MACRO_DELAYS.to_vec();
        let mut raw = fifteen(1700);
        raw[3] = json!(-5);
        raw[7] = json!(99_999);
        raw[11] = json!(1610.4);
        let out = normalize_delays(Some(&Value::Array(raw)));
        assert_eq!(out[3], 0);
        assert_eq!(out[7], 60_000);
        assert_eq!(out[11], 1610);
        // 字符串数字照收（Electron 的 Number("1500") 也认）
        let mut strs = fifteen(1600);
        strs[0] = json!("1500");
        assert_eq!(normalize_delays(Some(&Value::Array(strs)))[0], 1500);
        // 有一项不是数字 → 整组回默认，绝不混着用
        let mut bad = fifteen(1700);
        bad[9] = json!("abc");
        assert_eq!(normalize_delays(Some(&Value::Array(bad))), def);
    }

    #[test]
    fn hotkey_only_accepts_single_keys() {
        assert_eq!(normalize_hotkey("F9"), ("F9".to_string(), None));
        assert_eq!(normalize_hotkey("f9"), ("F9".to_string(), None));
        assert_eq!(normalize_hotkey(" f10 "), ("F10".to_string(), None));
        assert_eq!(normalize_hotkey("q"), ("Q".to_string(), None));
        assert_eq!(normalize_hotkey("5"), ("5".to_string(), None));
        assert_eq!(normalize_hotkey("esc"), ("Escape".to_string(), None));
        // 配置里压根没这个键 → 默认 F9，但不唠叨
        assert_eq!(normalize_hotkey(""), (DEFAULT_HOTKEY.to_string(), None));
        // 组合键 / 认不出的键 → 回退 F9 并给建议
        assert_eq!(normalize_hotkey("Ctrl+F9"), (DEFAULT_HOTKEY.to_string(), Some(WARN_SINGLE)));
        assert_eq!(normalize_hotkey("Shift+A"), (DEFAULT_HOTKEY.to_string(), Some(WARN_SINGLE)));
        assert_eq!(normalize_hotkey("F13"), (DEFAULT_HOTKEY.to_string(), Some(WARN_SINGLE)));
        assert_eq!(normalize_hotkey("这是啥"), (DEFAULT_HOTKEY.to_string(), Some(WARN_SINGLE)));
    }

    #[test]
    fn hotkey_maps_to_virtual_keys() {
        assert_eq!(hotkey_vk("F9"), Some(0x78));
        assert_eq!(hotkey_vk("F1"), Some(0x70));
        assert_eq!(hotkey_vk("A"), Some(0x41));
        assert_eq!(hotkey_vk("0"), Some(0x30));
        assert_eq!(hotkey_vk("Escape"), Some(0x1b));
        assert_eq!(hotkey_vk("Numpad7"), Some(0x67));
        assert_eq!(hotkey_vk("KeyF"), None); // autoshot 那边的写法不认
        assert_eq!(hotkey_vk("F13"), None);
    }

    #[test]
    fn mouse_move_threshold_is_300px() {
        assert!(!moved_too_far((0, 0), (0, 0)));
        assert!(!moved_too_far((100, 100), (399, 100)));
        assert!(moved_too_far((100, 100), (401, 100)));
        // 斜着 300+300 就是 424px，早该取消
        assert!(moved_too_far((0, 0), (300, 300)));
        assert!(!moved_too_far((0, 0), (200, 200)));
    }
}
