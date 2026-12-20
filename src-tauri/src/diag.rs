//! 诊断归档：对应 Electron 版 `src/diag-archive.js` 的"可发送证据包"。
//!
//! 原版把 `app.log`、Chromium 日志、PID 子进程日志和 `summary.txt` 打成一个目录，保留最近 5 份，
//! 用来查黑屏/崩溃。Tauri 版没有 Chromium 子进程日志，所以这里只收：
//!   - `app.log` 原件（`aquamap-data/app.log`）
//!   - `summary.txt`：版本/路径/关键设置/关键 state/日志里的警告与错误行
//! 入口是 `diag:open`（设置页"打开诊断目录"）。

use crate::settings;
use crate::state::AppState;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

const KEEP: usize = 5;
const MAX_SUMMARY_LOG_LINES: usize = 200;

fn stamp() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // 只求"目录名可排序、不重复"；本地时间字符串要时区库，这里不引
    format!("run-{secs}")
}

pub fn archive(app: &AppHandle) -> Value {
    let (app_data, cfg, state_snapshot) = {
        let st = app.state::<AppState>();
        let cfg = st.settings.lock().unwrap().clone();
        let snap = st.snapshot();
        // 只留排查要用的字段：整份 state 里还有几百个轨迹点，没必要
        let keep = [
            "appVersion",
            "mapId",
            "mapKey",
            "floor",
            "lastMapSource",
            "logSummary",
            "gameMode",
            "gameModeSource",
            "gameModeDetail",
            "autoShotStatus",
            "autoShotHotkey",
            "ocrHotkey",
            "mapsVersion",
        ];
        let mut picked = serde_json::Map::new();
        for k in keep {
            if let Some(v) = snap.get(k) {
                picked.insert(k.into(), v.clone());
            }
        }
        (st.app_data.clone(), cfg, Value::Object(picked))
    };
    let out = bundle(&app_data, &cfg, &state_snapshot);
    crate::commands::app_log(
        app,
        &format!(
            "[diag] 诊断归档：{}",
            out.get("path").and_then(|v| v.as_str()).unwrap_or("-")
        ),
    );
    out
}

/// 真正的打包逻辑（`base` = 配置目录，`app.log` 就在它下面）。
/// 抽出来是为了能单测：不依赖 AppHandle。
fn bundle(base: &Path, cfg: &Value, state: &Value) -> Value {
    let dir: PathBuf = base.join("diag").join(stamp());
    if let Err(e) = std::fs::create_dir_all(&dir) {
        return json!({ "ok": false, "error": format!("建目录失败：{e}"), "path": dir.to_string_lossy() });
    }

    // 1) app.log 原件
    let src_log = base.join("app.log");
    if src_log.is_file() {
        let _ = std::fs::copy(&src_log, dir.join("app.log"));
    }

    // 2) 关键日志行（错误/卡顿/各功能前缀），先看这里
    let mut picked: Vec<String> = Vec::new();
    if let Ok(text) = std::fs::read_to_string(&src_log) {
        for line in text.lines() {
            if line.contains("[lag]")
                || line.contains("[jank]")
                || line.contains("错误")
                || line.contains("失败")
                || line.contains("[autoshot]")
                || line.contains("[ocr]")
                || line.contains("[mode]")
                || line.contains("[goon]")
            {
                picked.push(line.to_string());
            }
        }
        if picked.len() > MAX_SUMMARY_LOG_LINES {
            picked = picked.split_off(picked.len() - MAX_SUMMARY_LOG_LINES);
        }
    }

    let mut summary = String::new();
    summary.push_str("淼图 Aquamap · Tauri 移植版 诊断摘要\n");
    summary.push_str(&format!(
        "版本：{}\n配置目录：{}\n日志路径：{}\n截图路径：{}\n游戏模式设置：{}\n小地图：radar={} visible={}\n",
        env!("CARGO_PKG_VERSION"),
        base.to_string_lossy(),
        settings::s(cfg, "logsPath"),
        settings::s(cfg, "screenshotsPath"),
        settings::s(cfg, "gameMode"),
        settings::b(cfg, "miniRadar", true),
        settings::b(cfg, "miniVisible", true),
    ));
    summary.push_str("\n== state 关键字段 ==\n");
    summary.push_str(&serde_json::to_string_pretty(state).unwrap_or_default());
    summary.push_str(&format!(
        "\n\n== 关键日志（最后 {} 行）==\n",
        picked.len()
    ));
    for l in &picked {
        summary.push_str(l);
        summary.push('\n');
    }
    if let Err(e) = std::fs::write(dir.join("summary.txt"), summary) {
        return json!({ "ok": false, "error": format!("写摘要失败：{e}"), "path": dir.to_string_lossy() });
    }

    // 3) 只留最近 KEEP 份（目录名里是 epoch 秒，字典序即时间序）
    if let Ok(rd) = std::fs::read_dir(base.join("diag")) {
        let mut dirs: Vec<PathBuf> = rd
            .filter_map(|e| e.ok())
            .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
            .map(|e| e.path())
            .collect();
        dirs.sort();
        while dirs.len() > KEEP {
            let old = dirs.remove(0);
            let _ = std::fs::remove_dir_all(&old);
        }
    }

    json!({ "ok": true, "path": dir.to_string_lossy(), "logLines": picked.len() })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("aq-diag-{tag}-{}", stamp()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn bundle_writes_summary_and_copies_log() {
        let base = temp_dir("ok");
        std::fs::write(
            base.join("app.log"),
            "[epoch_ms=1] [autoshot] 配置：已开启\n[epoch_ms=2] 普通行\n[lag] 渲染层长任务 200ms\n",
        )
        .unwrap();
        let cfg = json!({
            "logsPath": "C:\\Logs",
            "screenshotsPath": "C:\\Shots",
            "gameMode": "auto",
            "miniRadar": true,
            "miniVisible": false
        });
        let st = json!({ "mapId": "customs", "gameMode": "pve" });
        let out = bundle(&base, &cfg, &st);
        assert_eq!(out["ok"], true, "归档应成功：{out}");
        let p = PathBuf::from(out["path"].as_str().unwrap());
        assert!(p.join("app.log").is_file(), "app.log 应被复制");
        let summary = std::fs::read_to_string(p.join("summary.txt")).unwrap();
        assert!(summary.contains("日志路径：C:\\Logs"), "摘要要带日志路径");
        assert!(summary.contains("[autoshot]"), "摘要要挑出关键日志");
        assert!(!summary.contains("普通行"), "普通日志不该进摘要");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn bundle_keeps_only_five_runs() {
        let base = temp_dir("prune");
        for i in 0..7 {
            let d = base.join("diag").join(format!("run-{}", 1000 + i));
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("summary.txt"), "old").unwrap();
        }
        let out = bundle(&base, &json!({}), &json!({}));
        assert_eq!(out["ok"], true);
        let dirs: Vec<_> = std::fs::read_dir(base.join("diag"))
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
            .collect();
        assert_eq!(dirs.len(), KEEP, "最多保留 {KEEP} 份");
        let _ = std::fs::remove_dir_all(&base);
    }
}
