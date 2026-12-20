//! 全局热键：F6 开关小地图、大地图热键、雷达放大/缩小（可选）。
//!
//! 用 `tauri-plugin-global-shortcut` 注册 F 键/组合键；**单字母**（Electron 版常用 `M`）
//! 交给 `windows.rs` 的 `WH_KEYBOARD_LL` 键盘钩子：只有塔科夫在前台时才接管，
//! 避免在聊天框/浏览器里打不出这个字母。

use crate::settings;
use crate::state::AppState;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

fn normalize(accel: &str) -> Option<String> {
    let a = accel.trim();
    if a.is_empty() {
        return None;
    }
    if a == "=" {
        return Some("Equal".to_string());
    }
    if a == "-" {
        return Some("Minus".to_string());
    }
    let has_modifier = a.contains('+');
    let is_fkey = a.len() > 1
        && a.starts_with('F')
        && a[1..].chars().all(|c| c.is_ascii_digit());
    if !has_modifier && !is_fkey {
        return None;
    }
    Some(a.to_string())
}

/// 一条"注册状态"记录（渲染层 `renderHotkeyHint` 的输入，字段名别改）
fn hotkey_state(label: &str, raw: &str, want: &Option<String>, failed: &[String]) -> Value {
    match want {
        Some(a) if !failed.contains(a) => json!({
            "label": label, "accel": a, "ok": true, "error": Value::Null,
            "active": a, "warn": Value::Null,
        }),
        Some(a) => json!({
            "label": label, "accel": a, "ok": false,
            "error": "被其他程序占用，换个键试试",
            "active": Value::Null, "warn": Value::Null,
        }),
        None => json!({
            "label": label, "accel": raw, "ok": false,
            "error": "键名无法识别（用 F1~F12，或 Ctrl/Alt/Shift + 键）",
            "active": Value::Null, "warn": Value::Null,
        }),
    }
}

pub fn register_all(app: &AppHandle) {    let gs = app.global_shortcut();
    let _ = gs.unregister_all();

    let cfg = { app.state::<AppState>().settings.lock().unwrap().clone() };
    let mut entries: Vec<(String, &'static str)> = Vec::new();
    if let Some(v) = normalize(settings::s(&cfg, "miniHotkey")) {
        entries.push((v, "mini"));
    }
    if let Some(v) = normalize(settings::s(&cfg, "bigMapHotkey")) {
        entries.push((v, "bigmap"));
    }
    if settings::b(&cfg, "miniSizeHotkeys", false) {
        if let Some(v) = normalize(settings::s(&cfg, "miniSizeUpHotkey")) {
            entries.push((v, "bigger"));
        }
        if let Some(v) = normalize(settings::s(&cfg, "miniSizeDownHotkey")) {
            entries.push((v, "smaller"));
        }
    }

    if settings::b(&cfg, "ocrEnabled", false) {
        if let Some(v) = normalize(settings::s(&cfg, "ocrHotkey")) {
            entries.push((v, "ocr"));
        }
    }
    // 自动截图开关（默认 F4）：F 键不参与打字，直接走 global-shortcut 就行
    let auto_raw = settings::s(&cfg, "autoShotHotkey").to_string();
    let auto_want = normalize(&auto_raw);
    if let Some(v) = &auto_want {
        entries.push((v.clone(), "autoshot"));
    }

    let mut failed: Vec<String> = Vec::new();
    for (accel, kind) in entries {
        let app2 = app.clone();
        let res = gs.on_shortcut(accel.as_str(), move |_a, _s, ev| {
            if ev.state() != ShortcutState::Pressed {
                return;
            }
            match kind {
                "mini" => {
                    crate::windows::toggle_mini(&app2);
                }
                "bigmap" => {
                    crate::windows::toggle_bigmap(&app2);
                }
                "bigger" => {
                    crate::windows::resize_mini_by(&app2, -120.0);
                }
                "ocr" => {
                    crate::ocrprice::trigger(app2.clone());
                }
                "autoshot" => {
                    crate::autoshot::toggle(&app2);
                }
                _ => {
                    crate::windows::resize_mini_by(&app2, 120.0);
                }
            }
        });
        match res {
            Ok(_) => eprintln!("[hotkey] 已注册 {accel} -> {kind}"),
            Err(e) => {
                eprintln!("[hotkey] 注册失败 {accel}: {e}");
                failed.push(accel.clone());
            }
        }
    }

    // 注册结果广播给设置页：注册失败的唯一症状就是"按了没反应"，
    // 渲染层的 renderHotkeyHint 直接读这些字段写提示行（不写就是空白，用户看不出到底生效没有）。
    let mut info = serde_json::Map::new();
    info.insert(
        "autoShotHotkey".into(),
        hotkey_state("自动截图开关", &auto_raw, &auto_want, &failed),
    );
    info.insert(
        "miniHotkey".into(),
        hotkey_state(
            "小地图开关",
            settings::s(&cfg, "miniHotkey"),
            &normalize(settings::s(&cfg, "miniHotkey")),
            &failed,
        ),
    );
    if settings::b(&cfg, "ocrEnabled", false) {
        info.insert(
            "ocrHotkey".into(),
            hotkey_state(
                "查价快捷键",
                settings::s(&cfg, "ocrHotkey"),
                &normalize(settings::s(&cfg, "ocrHotkey")),
                &failed,
            ),
        );
    }
    crate::state::update(app, Value::Object(info));

    // 单字母（Electron 版常用 M）不走 global-shortcut，改由 windows.rs 的键盘钩子处理：
    // 只有"塔科夫在前台"时才接管并吞掉按键，等价于原版"鼠标锁定时才抢 M"。
    let raw = settings::s(&cfg, "bigMapHotkey").to_string();
    if !raw.is_empty() && normalize(&raw).is_none() {
        if crate::windows::single_letter_vk(&raw).is_some() {
            eprintln!("[hotkey] 大地图热键 `{raw}` 由键盘钩子接管（仅游戏前台生效）");
        } else {
            eprintln!("[hotkey] 大地图热键 `{raw}` 无效（用 F7 这类键，或单字母/数字）");
        }
    }
}
