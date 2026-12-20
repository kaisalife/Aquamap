//! 定时自动截图：**模拟游戏截图键**，不是应用自己截屏。
//!
//! 为什么必须是"替玩家按截图键"：定位只能来自游戏写出的带坐标截图
//! （文件名里有 x,y,z + 四元数），应用自己抓屏拿不到坐标。
//!
//! 对应 Electron 版的 `src/auto-shot.js`（`AutoShotRunner` + PowerShell 按键助手）。
//! 移植到 Rust 后不再启 PowerShell 常驻进程，直接调 user32 的 `keybd_event` /
//! `mouse_event`，判定逻辑与日志文案保持一致，设置页读的 `autoShotStatus`
//! 字段名也一个不改（renderer/map.js 的 `renderAutoShot` 直接吃）。
//!
//! 安全边界（和原版一致，别扩大）：
//!   - 只用 OS 级合成按键，不注入游戏进程、不读写游戏内存；
//!   - 只有「塔科夫在前台」时才按，免得把键打到浏览器/聊天框里；
//!   - 默认关；「连续没效果」只冷却 60 秒，不会永久停摆。

use crate::settings;
use crate::state::{self, AppState};
use crate::watch;
use serde_json::{json, Value};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Manager};

const DEFAULT_KEY: &str = "PrintScreen";
const DEFAULT_INTERVAL_SEC: u32 = 30;
const MIN_INTERVAL_SEC: u32 = 1; // 用户 2026-11-16：最快 1 秒
const MAX_INTERVAL_SEC: u32 = 600;
const NO_EFFECT_LIMIT: u32 = 3;
const NO_EFFECT_FAST_INTERVAL_SEC: u32 = 10;
const NO_EFFECT_WINDOW_MS: i64 = 30 * 1000;
const NO_EFFECT_COOLDOWN_MS: i64 = 60 * 1000;
/// 游戏里的「交互/搜索」键（F）：按着它时不自动截图，免得打断捡物/搜包
const HOLD_BLOCK_VK: u16 = 0x46;

#[derive(Clone, Copy, Debug, PartialEq)]
struct KeyCode {
    vk: u8,
    scan: u8,
    ext: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Press {
    Key(KeyCode),
    Mouse(u8),
}

const SPECIALS: &[(&str, u8, u8, bool)] = &[
    ("PrintScreen", 0x2c, 0x37, true),
    ("Insert", 0x2d, 0x52, true),
    ("Delete", 0x2e, 0x53, true),
    ("Home", 0x24, 0x47, true),
    ("End", 0x23, 0x4f, true),
    ("PageUp", 0x21, 0x49, true),
    ("PageDown", 0x22, 0x51, true),
    ("Space", 0x20, 0x39, false),
    ("Enter", 0x0d, 0x1c, true),
    ("Escape", 0x1b, 0x01, false),
    ("Tab", 0x09, 0x0f, false),
    ("Backquote", 0xc0, 0x29, false),
    ("Minus", 0xbd, 0x0c, false),
    ("Equal", 0xbb, 0x0d, false),
    ("BracketLeft", 0xdb, 0x1a, false),
    ("BracketRight", 0xdd, 0x1b, false),
    ("Semicolon", 0xba, 0x27, false),
    ("Quote", 0xde, 0x28, false),
    ("Comma", 0xbc, 0x33, false),
    ("Period", 0xbe, 0x34, false),
    ("Slash", 0xbf, 0x35, false),
    ("Backslash", 0xdc, 0x2b, false),
    ("NumpadAdd", 0x6b, 0x4e, false),
    ("NumpadSubtract", 0x6d, 0x4a, false),
    ("NumpadMultiply", 0x6a, 0x37, false),
    ("NumpadDivide", 0x6f, 0x35, true),
    ("NumpadDecimal", 0x6e, 0x53, false),
    ("CapsLock", 0x14, 0x3a, false),
];

/// F1..F12 的扫描码：keybd_event 走 SCANCODE 模式时游戏才认（原版踩过"按了 6 次没截图"）
const FKEY_SCAN: [u8; 12] = [
    0x3b, 0x3c, 0x3d, 0x3e, 0x3f, 0x40, 0x41, 0x42, 0x43, 0x44, 0x57, 0x58,
];
/// A..Z 的扫描码（按字母顺序，不是键盘排布）：
/// keybd_event 走 SCANCODE 时 vk 恒为 0、只认 scan，填错就等于发了一个不存在的键
/// （原版 2026-12-07 踩过：字母全填 0，游戏里一点反应都没有，日志还全是 ok）
const LETTER_SCAN: [u8; 26] = [
    0x1e, 0x30, 0x2e, 0x20, 0x12, 0x21, 0x22, 0x23, 0x17, 0x24, 0x25, 0x26, 0x32, 0x31, 0x18,
    0x19, 0x10, 0x13, 0x1f, 0x14, 0x16, 0x2f, 0x11, 0x2d, 0x15, 0x2c,
];
const DIGIT_SCAN: [u8; 10] = [0x0b, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a];
const NUMPAD_SCAN: [u8; 10] = [0x52, 0x4f, 0x50, 0x51, 0x4b, 0x4c, 0x4d, 0x47, 0x48, 0x49];

fn modifier_code(name: &str) -> Option<KeyCode> {
    match name {
        "Control" => Some(KeyCode { vk: 0x11, scan: 0x1d, ext: false }),
        "Alt" => Some(KeyCode { vk: 0x12, scan: 0x38, ext: false }),
        "Shift" => Some(KeyCode { vk: 0x10, scan: 0x2a, ext: false }),
        "Super" => Some(KeyCode { vk: 0x5b, scan: 0x5b, ext: true }),
        _ => None,
    }
}

fn canonical_key(name: &str) -> Option<String> {
    let lower = name.to_ascii_lowercase();
    for (n, _, _, _) in SPECIALS {
        if n.eq_ignore_ascii_case(&lower) {
            return Some((*n).to_string());
        }
    }
    if lower == "mouse4" {
        return Some("Mouse4".into());
    }
    if lower == "mouse5" {
        return Some("Mouse5".into());
    }
    if let Some(rest) = lower.strip_prefix('f') {
        if let Ok(n) = rest.parse::<u32>() {
            if (1..=12).contains(&n) {
                return Some(format!("F{n}"));
            }
        }
    }
    if let Some(rest) = lower.strip_prefix("key") {
        let mut it = rest.chars();
        if let (Some(c), None) = (it.next(), it.next()) {
            if c.is_ascii_lowercase() {
                return Some(format!("Key{}", c.to_ascii_uppercase()));
            }
        }
    }
    if let Some(rest) = lower.strip_prefix("digit") {
        if rest.len() == 1 && rest.chars().all(|c| c.is_ascii_digit()) {
            return Some(format!("Digit{rest}"));
        }
    }
    if let Some(rest) = lower.strip_prefix("numpad") {
        if rest.len() == 1 && rest.chars().all(|c| c.is_ascii_digit()) {
            return Some(format!("Numpad{rest}"));
        }
    }
    None
}

/// 归一化单个键名：认不出来返回 None（绝不猜一个"差不多"的键出来乱按）
pub fn normalize_key_name(raw: &str) -> Option<String> {
    let s: String = raw
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '_' && *c != '-')
        .collect();
    if s.is_empty() {
        return None;
    }
    let lower = s.to_ascii_lowercase();
    let alias = match lower.as_str() {
        "prtsc" | "prtscr" | "print" | "snapshot" => Some("PrintScreen"),
        "esc" => Some("Escape"),
        "return" => Some("Enter"),
        "spacebar" => Some("Space"),
        "pageup" => Some("PageUp"),
        "pagedown" => Some("PageDown"),
        "capslock" => Some("CapsLock"),
        "mb4" | "mouseback" | "xbutton1" | "side1" | "鼠标4" | "鼠标侧键后退" => Some("Mouse4"),
        "mb5" | "mouseforward" | "xbutton2" | "side2" | "鼠标5" | "鼠标侧键前进" => Some("Mouse5"),
        _ => None,
    };
    if let Some(a) = alias {
        return Some(a.to_string());
    }
    if s.chars().count() == 1 {
        let c = s.chars().next().unwrap();
        if c.is_ascii_alphabetic() {
            return Some(format!("Key{}", c.to_ascii_uppercase()));
        }
        if c.is_ascii_digit() {
            return Some(format!("Digit{c}"));
        }
    }
    if let Some(rest) = lower.strip_prefix("num") {
        if rest.len() == 1 && rest.chars().all(|c| c.is_ascii_digit()) {
            return Some(format!("Numpad{rest}"));
        }
    }
    canonical_key(&s)
}

/// 归一化组合键：`Ctrl+Shift+P` → `Control+Shift+KeyP`（修饰键固定顺序在前）
pub fn normalize_key_combo(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let mut mods: Vec<&'static str> = Vec::new();
    let mut main: Option<String> = None;
    for part in s.split('+').map(|p| p.trim()).filter(|p| !p.is_empty()) {
        let lower = part
            .chars()
            .filter(|c| !c.is_whitespace() && *c != '_' && *c != '-')
            .collect::<String>()
            .to_ascii_lowercase();
        let m = match lower.as_str() {
            "ctrl" | "control" | "ctl" => Some("Control"),
            "alt" | "option" | "opt" => Some("Alt"),
            "shift" => Some("Shift"),
            "super" | "win" | "windows" | "meta" | "cmd" | "lwin" => Some("Super"),
            _ => None,
        };
        if let Some(m) = m {
            if !mods.contains(&m) {
                mods.push(m);
            }
            continue;
        }
        let key = normalize_key_name(part)?;
        if main.is_some() {
            return None; // 两个主键不是组合键，是手滑
        }
        main = Some(key);
    }
    let main = main?; // 只按了修饰键
    if main.starts_with("Mouse") && !mods.is_empty() {
        return None; // 鼠标侧键不做组合
    }
    let mut out: Vec<String> = Vec::new();
    for order in ["Control", "Alt", "Shift", "Super"] {
        if mods.contains(&order) {
            out.push(order.to_string());
        }
    }
    out.push(main);
    Some(out.join("+"))
}

fn key_code(name: &str) -> Option<KeyCode> {
    if let Some(m) = modifier_code(name) {
        return Some(m);
    }
    for (n, vk, scan, ext) in SPECIALS {
        if *n == name {
            return Some(KeyCode { vk: *vk, scan: *scan, ext: *ext });
        }
    }
    if let Some(rest) = name.strip_prefix('F') {
        if let Ok(n) = rest.parse::<usize>() {
            if (1..=12).contains(&n) {
                return Some(KeyCode {
                    vk: (0x6f + n) as u8,
                    scan: FKEY_SCAN[n - 1],
                    ext: false,
                });
            }
        }
    }
    if let Some(rest) = name.strip_prefix("Key") {
        let c = rest.chars().next()?;
        if rest.chars().count() == 1 && c.is_ascii_uppercase() {
            let i = (c as u8 - b'A') as usize;
            return Some(KeyCode { vk: 0x41 + i as u8, scan: LETTER_SCAN[i], ext: false });
        }
    }
    if let Some(rest) = name.strip_prefix("Digit") {
        let d = rest.parse::<usize>().ok()?;
        if rest.chars().count() == 1 {
            return Some(KeyCode { vk: (0x30 + d) as u8, scan: DIGIT_SCAN[d], ext: false });
        }
    }
    if let Some(rest) = name.strip_prefix("Numpad") {
        let d = rest.parse::<usize>().ok()?;
        if rest.chars().count() == 1 {
            return Some(KeyCode { vk: (0x60 + d) as u8, scan: NUMPAD_SCAN[d], ext: false });
        }
    }
    None
}

/// 组合键 → 按下顺序的按键序列（修饰键在前，主键在最后）
pub fn key_to_presses(combo: &str) -> Vec<Press> {
    let Some(norm) = normalize_key_combo(combo) else {
        return Vec::new();
    };
    norm.split('+')
        .filter_map(|p| match p {
            "Mouse4" => Some(Press::Mouse(1)),
            "Mouse5" => Some(Press::Mouse(2)),
            other => key_code(other).map(Press::Key),
        })
        .collect()
}

fn single_display(name: &str) -> String {
    match name {
        "PrintScreen" => "Print Screen".into(),
        "Mouse4" => "鼠标侧键（后退）".into(),
        "Mouse5" => "鼠标侧键（前进）".into(),
        "Control" => "Ctrl".into(),
        "Super" => "Win".into(),
        _ => {
            if let Some(rest) = name.strip_prefix("Key") {
                return rest.to_string();
            }
            if let Some(rest) = name.strip_prefix("Digit") {
                return rest.to_string();
            }
            if let Some(rest) = name.strip_prefix("Numpad") {
                return format!("小键盘{rest}");
            }
            name.to_string()
        }
    }
}

pub fn key_display_name(combo: &str) -> String {
    let norm = normalize_key_combo(combo).unwrap_or_else(|| DEFAULT_KEY.to_string());
    norm.split('+').map(single_display).collect::<Vec<_>>().join("+")
}

pub fn clamp_interval(v: Option<&Value>) -> u32 {
    let n = v.and_then(|x| x.as_f64()).unwrap_or(DEFAULT_INTERVAL_SEC as f64);
    if !n.is_finite() {
        return DEFAULT_INTERVAL_SEC;
    }
    (n.round() as i64).clamp(MIN_INTERVAL_SEC as i64, MAX_INTERVAL_SEC as i64) as u32
}

// ---------------------------------------------------------------------------
// 发送按键（Windows）
// ---------------------------------------------------------------------------

#[cfg(windows)]
fn send_presses(presses: &[Press]) -> &'static str {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        keybd_event, mouse_event, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE,
        MOUSEEVENTF_XDOWN, MOUSEEVENTF_XUP,
    };
    unsafe {
        for p in presses {
            match p {
                Press::Key(k) => {
                    let mut flags = KEYEVENTF_SCANCODE;
                    if k.ext {
                        flags |= KEYEVENTF_EXTENDEDKEY;
                    }
                    keybd_event(0, k.scan, flags, 0);
                }
                Press::Mouse(x) => mouse_event(MOUSEEVENTF_XDOWN, 0, 0, *x as i32, 0),
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        std::thread::sleep(Duration::from_millis(40));
        for p in presses.iter().rev() {
            match p {
                Press::Key(k) => {
                    let mut flags = KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP;
                    if k.ext {
                        flags |= KEYEVENTF_EXTENDEDKEY;
                    }
                    keybd_event(0, k.scan, flags, 0);
                }
                Press::Mouse(x) => mouse_event(MOUSEEVENTF_XUP, 0, 0, *x as i32, 0),
            }
        }
    }
    "ok"
}

#[cfg(not(windows))]
fn send_presses(_presses: &[Press]) -> &'static str {
    "err"
}

fn foreground_is_game() -> bool {
    crate::windows::foreground_is_game()
}

#[cfg(windows)]
fn hold_key_down() -> bool {
    crate::windows::key_down(HOLD_BLOCK_VK)
}

#[cfg(not(windows))]
fn hold_key_down() -> bool {
    false
}

// ---------------------------------------------------------------------------
// 运行状态
// ---------------------------------------------------------------------------

struct Cfg {
    enabled: bool,
    key: String,
    interval: u32,
}

struct Rt {
    cfg: Cfg,
    in_raid: bool,
    in_raid_why: &'static str,
    dir_ok: bool,
    paused: bool,
    pause_reason: Option<&'static str>,
    resume_at: i64,
    no_effect: u32,
    no_effect_since: i64,
    presses: u64,
    last_at: i64,
    last_result: Option<String>,
    last_skip: &'static str,
    last_publish: i64,
    session: String,
    /// 上一次看到的日志事件类型：只在"刚变成 game-spawned"那一刻做一次性动作
    last_ev: String,
    /// `GameSpawned` 之后 5 秒补拍一次的时刻（0 = 没有待办）。
    /// 原版 main.js 用的是 `setTimeout(forceShoot, 5000)`：倒计时约 10 秒，
    /// 那一刻画面已经正常、人还没动，补一张正好记下落地位置。
    spawn_shot_at: i64,
}

fn rt() -> MutexGuard<'static, Rt> {
    static RT: OnceLock<Mutex<Rt>> = OnceLock::new();
    RT.get_or_init(|| {
        Mutex::new(Rt {
            cfg: Cfg {
                enabled: false,
                key: DEFAULT_KEY.to_string(),
                interval: DEFAULT_INTERVAL_SEC,
            },
            in_raid: false,
            in_raid_why: "no-log-session",
            dir_ok: true,
            paused: false,
            pause_reason: None,
            resume_at: 0,
            no_effect: 0,
            no_effect_since: 0,
            presses: 0,
            last_at: 0,
            last_result: None,
            last_skip: "disabled",
            last_publish: 0,
            session: String::new(),
            last_ev: String::new(),
            spawn_shot_at: 0,
        })
    })
    .lock()
    .unwrap()
}

fn log(app: &AppHandle, msg: &str) {
    crate::commands::app_log(app, &format!("[autoshot] {msg}"));
}

fn stats(g: &Rt, now: i64) -> Value {
    let window_ms = if g.cfg.interval <= NO_EFFECT_FAST_INTERVAL_SEC {
        NO_EFFECT_WINDOW_MS
    } else {
        0
    };
    let next_in = if g.cfg.enabled && g.last_at > 0 {
        (g.last_at + g.cfg.interval as i64 * 1000).saturating_sub(now)
    } else {
        0
    };
    json!({
        "enabled": g.cfg.enabled,
        "key": g.cfg.key,
        "intervalSec": g.cfg.interval,
        "presses": g.presses,
        "lastAt": if g.last_at > 0 { json!(g.last_at) } else { Value::Null },
        "lastResult": g.last_result.clone().map(Value::String).unwrap_or(Value::Null),
        "lastSkip": g.last_skip,
        "paused": g.paused,
        "pauseReason": g.pause_reason.map(Value::from).unwrap_or(Value::Null),
        "running": true,
        "busy": false,
        "noEffect": g.no_effect,
        "noEffectForMs": if g.no_effect > 0 && g.no_effect_since > 0 { now.saturating_sub(g.no_effect_since) } else { 0 },
        "noEffectWindowMs": window_ms,
        "resumeInMs": if g.paused && g.pause_reason == Some("no-effect") && g.resume_at > now { g.resume_at - now } else { 0 },
        "inRaid": g.in_raid,
        "dirOk": g.dir_ok,
        "nextInMs": next_in,
        "dryRun": false,
    })
}

/// 状态广播节流：正常最多 5 秒一次（1 Hz 全量 state 广播 + state.json 落盘太浪费）
fn publish(app: &AppHandle, force: bool) {
    let now = watch::now_ms();
    let value = {
        let mut g = rt();
        if !force && now.saturating_sub(g.last_publish) < 5000 {
            return;
        }
        g.last_publish = now;
        stats(&g, now)
    };
    state::update(app, json!({ "autoShotStatus": value }));
}

/// 配置变 / 截图目录变时调用：重新校验键名与间隔，必要时解除"连续没效果"冷却
pub fn apply(app: &AppHandle) {
    let (enabled, key_raw, interval) = {
        let st = app.state::<AppState>();
        let cfg = st.settings.lock().unwrap();
        let ashot = cfg.get("autoShot").cloned().unwrap_or_else(|| json!({}));
        (
            ashot.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false),
            ashot.get("key").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            clamp_interval(ashot.get("intervalSec")),
        )
    };
    let key = normalize_key_combo(&key_raw).unwrap_or_else(|| DEFAULT_KEY.to_string());
    {
        let mut g = rt();
        let changed = g.cfg.enabled != enabled || g.cfg.key != key || g.cfg.interval != interval;
        g.cfg = Cfg { enabled, key: key.clone(), interval };
        if enabled && changed {
            // 重开 / 改键 / 改间隔 = 给一次重试机会
            g.paused = false;
            g.pause_reason = None;
            g.resume_at = 0;
            g.no_effect = 0;
            g.no_effect_since = 0;
            g.last_at = 0; // 改完设置立刻试一次
        }
        g.last_skip = if enabled { "interval" } else { "disabled" };
    }
    log(
        app,
        &format!(
            "配置：{} · 每 {interval} 秒 · 键 {}",
            if enabled { "已开启" } else { "已关闭" },
            key_display_name(&key)
        ),
    );
    publish(app, true);
}

/// F4（可改）开关：改配置 → 落盘 → 应用 → 广播，和设置页复选框同一条路
pub fn toggle(app: &AppHandle) {
    let (on, snapshot) = {
        let st = app.state::<AppState>();
        let mut cfg = st.settings.lock().unwrap();
        let cur = cfg
            .get("autoShot")
            .and_then(|v| v.get("enabled"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let on = !cur;
        if !cfg.get("autoShot").map(|v| v.is_object()).unwrap_or(false) {
            cfg["autoShot"] = json!({ "enabled": on, "intervalSec": DEFAULT_INTERVAL_SEC, "key": DEFAULT_KEY });
        } else {
            cfg["autoShot"]["enabled"] = json!(on);
        }
        (on, cfg.clone())
    };
    {
        let st = app.state::<AppState>();
        settings::save_async(st.settings_path.clone(), snapshot);
    }
    apply(app);
    log(app, &format!("快捷键切换：{}", if on { "开启" } else { "关闭" }));
    state::update(
        app,
        json!({ "raidAlert": { "kind": if on { "autoshot-on" } else { "autoshot-off" }, "at": watch::now_ms(), "remain": 0 } }),
    );
}

/// 拿到一次新定位：说明按键真的生效了，清掉"连续没效果"计数
pub fn note_position(app: &AppHandle) {
    let (was_paused, had) = {
        let mut g = rt();
        let was = g.paused && g.pause_reason == Some("no-effect");
        if was {
            g.paused = false;
            g.pause_reason = None;
            g.resume_at = 0;
        }
        let had = g.no_effect > 0;
        g.no_effect = 0;
        g.no_effect_since = 0;
        (was, had)
    };
    if was_paused {
        log(app, "又拿到定位了，已恢复自动按键");
    }
    if was_paused || had {
        publish(app, true);
    }
}

/// 截到图了（目录里出现新文件）：按键生效 ≠ 定位解析成功，但都能清计数
pub fn note_screenshot(app: &AppHandle, file: &str) {
    let (was_paused, had) = {
        let mut g = rt();
        let was = g.paused && g.pause_reason == Some("no-effect");
        if was {
            g.paused = false;
            g.pause_reason = None;
            g.resume_at = 0;
        }
        let had = g.no_effect > 0;
        g.no_effect = 0;
        g.no_effect_since = 0;
        (was, had)
    };
    if had || was_paused {
        log(
            app,
            &format!(
                "截到图了（{file}），按键有效{}{}",
                if was_paused { "，已恢复自动按键" } else { "" },
                if had && !was_paused { "，计数清零" } else { "" }
            ),
        );
        publish(app, true);
    }
}

/// 局内判定：会话存在 + 认出过地图 + 最近日志事件已经进图。
/// 进图事件置位、`CompleteSelectedProfile` / 新一局匹配开始清位（和原版的 enteredMap 等价）。
fn refresh_context(app: &AppHandle) {
    let st = app.state::<AppState>();
    let (session, ev, map_id) = {
        let state = st.state.lock().unwrap();
        let ls = state.get("logSummary").cloned().unwrap_or(Value::Null);
        let session = ls.get("session").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let ev = ls
            .get("lastEvent")
            .and_then(|v| v.get("type"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let map_id = state.get("mapId").and_then(|v| v.as_str()).unwrap_or("").to_string();
        (session, ev, map_id)
    };
    let dir = {
        let cfg = st.settings.lock().unwrap();
        settings::s(&cfg, "screenshotsPath").to_string()
    };
    // 目录不存在就建出来：游戏装在别的盘 / 从没按过截图键时这个目录压根没有，
    // 直接 dirOk=false 会静默跳过，日志里一个字都没有（原版踩过）
    let dir_ok = if dir.trim().is_empty() {
        false
    } else if std::path::Path::new(&dir).is_dir() {
        true
    } else {
        match std::fs::create_dir_all(&dir) {
            Ok(_) => {
                log(app, &format!("截图目录不存在，已创建：{dir}"));
                true
            }
            Err(e) => {
                log(app, &format!("截图目录不可用：{dir} · {e}"));
                false
            }
        }
    };
    let mut g = rt();
    if g.session != session {
        g.session = session;
        g.in_raid = false;
    }
    let now = watch::now_ms();
    // 事件切换：只在"刚变成某个事件"那一刻做一次性动作
    if g.last_ev != ev {
        g.last_ev = ev.clone();
        if ev == "game-spawned" {
            // 倒计时开始：这一刻还是加载画面，先不按；5 秒后补拍一张记下落地位置，
            // 真正开始按要等 game-starting / game-started（用户 2026-11-26 的要求）
            g.spawn_shot_at = now + 5000;
            g.in_raid = false;
            g.paused = false;
            g.pause_reason = None;
            g.resume_at = 0;
            g.no_effect = 0;
            g.no_effect_since = 0;
        }
        if ev == "scene-preset" || ev == "network-game-create" {
            // 新一局：上一局的"等进场"待办作废
            g.spawn_shot_at = 0;
            g.in_raid = false;
        }
    }
    let why = if g.session.is_empty() {
        "no-log-session"
    } else if map_id.is_empty() {
        "no-map"
    } else {
        ""
    };
    match ev.as_str() {
        "game-starting" | "game-started" => {
            if why.is_empty() {
                g.in_raid = true;
            }
        }
        "profile-selected" | "matching-start" | "matching-completed" | "transit" => {
            g.in_raid = false;
            g.spawn_shot_at = 0;
        }
        _ => {}
    }
    if !why.is_empty() {
        g.in_raid = false;
    }
    g.in_raid_why = if why.is_empty() { "not-entered" } else { why };
    g.dir_ok = dir_ok;
}

fn skip(g: &mut Rt, app: &AppHandle, reason: &'static str) {
    if g.last_skip != reason {
        g.last_skip = reason;
        log(
            app,
            &format!(
                "跳过（{reason}）inRaid={} dirOk={} why={}",
                g.in_raid, g.dir_ok, g.in_raid_why
            ),
        );
    }
}

fn after(g: &mut Rt, app: &AppHandle, result: &'static str, now: i64) {
    g.last_result = Some(result.to_string());
    if result == "ok" {
        if g.no_effect == 0 {
            g.no_effect_since = now;
        }
        g.no_effect += 1;
        let window_ms = if g.cfg.interval <= NO_EFFECT_FAST_INTERVAL_SEC {
            NO_EFFECT_WINDOW_MS
        } else {
            0
        };
        let streak_ms = if g.no_effect_since > 0 {
            now.saturating_sub(g.no_effect_since)
        } else {
            0
        };
        let reached = if window_ms > 0 {
            g.no_effect >= NO_EFFECT_LIMIT && streak_ms >= window_ms
        } else {
            g.no_effect >= NO_EFFECT_LIMIT
        };
        let streak = if window_ms > 0 {
            format!("已连续 {} 秒没拿到（{} 次）", streak_ms / 1000, g.no_effect)
        } else {
            format!("连续无效果 {}/{}", g.no_effect, NO_EFFECT_LIMIT)
        };
        log(
            app,
            &format!(
                "按下 {} -> {result}（第 {} 次，{streak}）",
                key_display_name(&g.cfg.key),
                g.presses
            ),
        );
        if reached {
            g.paused = true;
            g.pause_reason = Some("no-effect");
            g.resume_at = now + NO_EFFECT_COOLDOWN_MS;
            log(
                app,
                "连续没拿到新定位，先歇 60 秒再试（加载画面里按没用，进图后会自动恢复）。\
                 若游戏以管理员身份运行，本程序也要用管理员身份启动，否则按键会被系统静默丢弃",
            );
        }
    } else if !result.starts_with("skip:") {
        log(app, &format!("这次没按成（{result}）"));
    }
}

fn tick(app: &AppHandle) {
    refresh_context(app);
    let now = watch::now_ms();
    let mut g = rt();
    if !g.cfg.enabled {
        skip(&mut g, app, "disabled");
        return;
    }
    if g.paused {
        if g.pause_reason == Some("no-effect") && g.resume_at > 0 && now >= g.resume_at {
            g.paused = false;
            g.pause_reason = None;
            g.resume_at = 0;
            g.no_effect = 0;
            g.no_effect_since = 0;
            g.last_at = 0;
            log(app, "冷却结束，再试一次");
        } else {
            let why = g.pause_reason.unwrap_or("paused");
            skip(&mut g, app, why);
            return;
        }
    }
    // 进图补拍：GameSpawned 后 5 秒的那一张不看"已在局内"，也不看间隔
    let force = g.spawn_shot_at > 0 && now >= g.spawn_shot_at;
    if !g.in_raid && !force {
        skip(&mut g, app, "not-in-raid");
        return;
    }
    if !g.dir_ok {
        skip(&mut g, app, "no-dir");
        return;
    }
    if hold_key_down() {
        skip(&mut g, app, "hold-blocking");
        return;
    }
    if !force && g.last_at > 0 && now.saturating_sub(g.last_at) < g.cfg.interval as i64 * 1000 {
        skip(&mut g, app, "interval");
        return;
    }
    if force {
        g.spawn_shot_at = 0;
    }
    g.last_at = now;
    g.presses += 1;
    let key = g.cfg.key.clone();
    let presses = key_to_presses(&key);
    let result = if !foreground_is_game() {
        "skip:not-foreground"
    } else if presses.is_empty() {
        "err"
    } else {
        g.last_skip = "pressed";
        send_presses(&presses)
    };
    after(&mut g, app, result, now);
    drop(g);
    publish(app, false);
}

/// 无 GUI 冒烟测试（`--autoshot-test <键名>`）：只验"键名 → 扫描码 → keybd_event"这条通道，
/// 不碰局内/前台判定。和 `--ocr-grab-test` 一样，是给排障用的，不参与正常流程。
pub fn cli_test(key: &str) -> i32 {
    let presses = key_to_presses(key);
    if presses.is_empty() {
        eprintln!("[autoshot-test] 键名无法识别：{key}");
        return 2;
    }
    println!(
        "[autoshot-test] 发送 {}（{} 个按键事件）",
        key_display_name(key),
        presses.len()
    );
    let r = send_presses(&presses);
    println!("[autoshot-test] 结果：{r}");
    if r == "ok" {
        0
    } else {
        1
    }
}

/// 起常驻线程（setup 里调一次）；没开功能时只是空转 1 次/秒
pub fn spawn(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(1000));
        tick(&app);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_names_are_normalized() {
        assert_eq!(normalize_key_name("P").as_deref(), Some("KeyP"));
        assert_eq!(normalize_key_name("p").as_deref(), Some("KeyP"));
        assert_eq!(normalize_key_name("Print Screen").as_deref(), Some("PrintScreen"));
        assert_eq!(normalize_key_name("prtsc").as_deref(), Some("PrintScreen"));
        assert_eq!(normalize_key_name("f2").as_deref(), Some("F2"));
        assert_eq!(normalize_key_name("mouse4").as_deref(), Some("Mouse4"));
        assert_eq!(normalize_key_name("鼠标4").as_deref(), Some("Mouse4"));
        assert_eq!(normalize_key_name("numpad3").as_deref(), Some("Numpad3"));
        assert_eq!(normalize_key_name("这是啥"), None);
    }

    #[test]
    fn combos_keep_modifier_order() {
        assert_eq!(
            normalize_key_combo("shift + ctrl + p").as_deref(),
            Some("Control+Shift+KeyP")
        );
        assert_eq!(normalize_key_combo("Ctrl+Shift+P").as_deref(), Some("Control+Shift+KeyP"));
        assert_eq!(normalize_key_combo("A+B"), None); // 两个主键
        assert_eq!(normalize_key_combo("Ctrl"), None); // 只有修饰键
        assert_eq!(normalize_key_combo("Ctrl+Mouse4"), None);
    }

    #[test]
    fn presses_carry_scan_codes() {
        let p = key_to_presses("PrintScreen");
        assert_eq!(p.len(), 1);
        assert_eq!(
            p[0],
            Press::Key(KeyCode { vk: 0x2c, scan: 0x37, ext: true })
        );
        let p = key_to_presses("F2");
        assert_eq!(p[0], Press::Key(KeyCode { vk: 0x71, scan: 0x3c, ext: false }));
        let p = key_to_presses("Control+Shift+KeyP");
        assert_eq!(p.len(), 3);
        assert_eq!(p[2], Press::Key(KeyCode { vk: 0x50, scan: 0x19, ext: false }));
        assert!(key_to_presses("Ctrl+Mouse5").is_empty());
    }

    #[test]
    fn interval_is_clamped() {
        assert_eq!(clamp_interval(None), 30);
        assert_eq!(clamp_interval(Some(&json!(0))), 1);
        assert_eq!(clamp_interval(Some(&json!(9999))), 600);
        assert_eq!(clamp_interval(Some(&json!(12.6))), 13);
        assert_eq!(clamp_interval(Some(&json!("abc"))), 30);
    }

    #[test]
    fn display_names_match_ui() {
        assert_eq!(key_display_name("PrintScreen"), "Print Screen");
        assert_eq!(key_display_name("Control+Shift+KeyP"), "Ctrl+Shift+P");
        assert_eq!(key_display_name("Mouse4"), "鼠标侧键（后退）");
        assert_eq!(key_display_name("Numpad7"), "小键盘7");
    }
}
