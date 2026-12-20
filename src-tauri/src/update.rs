//! 更新提示（**已停用联网检查**）。
//!
//! 背景：本移植版是归档发布，基本不再维护。原 Electron 版会请求上游仓库的 Releases、
//! 下载并替换程序；移植版既没有发布流水线，也不该把用户引到原版的下载页，所以这里
//! 刻意**不联网**：
//!
//! - `update:check` 直接返回 "no-update"，只更新说明文案；
//! - `update:open-page` 打开本仓库的 Releases（`RELEASES_PAGE`），由用户自行下载；
//! - `download/apply` 明确返回不支持，不伪装进度。
//!
//! 保留 `current/latest/enabled/...` 这些字段，是为了让渲染层（`renderUpdateState`）
//! 不用改一行代码也能正常显示。

use serde_json::{json, Value};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter};

pub const CURRENT_VERSION: &str = "2.6.8";
/// 本移植版的发布页（下载入口）。发布到别的仓库时只改这一行。
pub const RELEASES_PAGE: &str = "https://github.com/kaisalife/Aquamap/releases";

const NOTES: &str = "本版已归档，不提供在线更新检查。需要新版本请到发布页手动下载；\
配置 / 标注 / 任务进度都保存在 aquamap-data，替换程序时不要删它。";

static STATE: OnceLock<Mutex<Value>> = OnceLock::new();

fn state_cell() -> &'static Mutex<Value> {
    STATE.get_or_init(|| {
        Mutex::new(json!({
            "current": CURRENT_VERSION,
            "enabled": false,
            "latest": Value::Null,
            "checking": false,
            "downloading": false,
            "applying": false,
            "ready": false,
            "lastResult": "no-update",
            "error": Value::Null,
            "notes": NOTES,
            "url": RELEASES_PAGE,
            "progress": Value::Null,
            "checkedAt": 0,
        }))
    })
}

pub fn state() -> Value {
    state_cell().lock().map(|g| g.clone()).unwrap_or(Value::Null)
}

fn patch(app: &AppHandle, f: impl FnOnce(&mut Value)) {
    if let Ok(mut g) = state_cell().lock() {
        f(&mut g);
        let snapshot = g.clone();
        drop(g);
        let _ = app.emit("update:state", snapshot);
    }
}

fn now_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// 兼容原来的调用点：不再发请求，直接把状态落到"已是最新 / 不提供更新"。
pub fn check_async(app: &AppHandle, _force: bool) {
    patch(app, |s| {
        s["checking"] = json!(false);
        s["downloading"] = json!(false);
        s["applying"] = json!(false);
        s["ready"] = json!(false);
        s["latest"] = Value::Null;
        s["error"] = Value::Null;
        s["lastResult"] = json!("no-update");
        s["notes"] = json!(NOTES);
        s["url"] = json!(RELEASES_PAGE);
        s["checkedAt"] = json!(now_ms());
    });
}

/// download/apply：本移植版没有签名更新包，明确告知而不是伪装进度
pub fn not_supported(app: &AppHandle, action: &str) -> Value {
    patch(app, |s| {
        s["error"] = json!("apply-failed");
        s["notes"] = json!("本版不提供自动替换，请点「打开发布页」手动下载。");
    });
    let mut out = state();
    out["ok"] = json!(false);
    out["action"] = json!(action);
    out
}

/// 自检用：一行可读结果（不发请求）
pub fn probe() -> String {
    format!("更新检查  = 已停用（归档版，不联网；当前 {CURRENT_VERSION}）")
}
