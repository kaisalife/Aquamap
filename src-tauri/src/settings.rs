//! settings.json 的读写：默认值 + 深合并 + 原子写。

use serde_json::{json, Value};
use std::path::Path;

pub fn defaults() -> Value {
    json!({
        "logsPath": "",
        "onboarded": false,
        "screenshotsPath": default_screenshots_dir(),
        "ocrHotkey": "F3",
        "miniRadar": true,
        "miniVisible": true,
        "miniSize": 220,
        "miniShape": "circle",
        "miniAutoCenter": true,
        "miniScale": 1.0,
        "miniPos": null,
        "miniDisplayId": null,
        "miniOpacity": 0.8,
        "miniRotate": false,
        "miniClickThrough": true,
        "autoShot": { "enabled": true, "intervalSec": 15, "key": "F2" },
        "autoShotHotkey": "F4",
        "miniHotkey": "F6",
        "bigMapHotkey": "F7",
        "bigmapResident": false,
        "miniSizeUpHotkey": "=",
        "miniSizeDownHotkey": "-",
        "mapRenderMode": "svg",
        "miniSizeHotkeys": false,
        "fitnessMacroEnabled": false,
        "fitnessMacroHotkey": "F9",
        // 15 次左键前的等待（毫秒，用户 2026-11-17 给的值），和 src/fitness.rs 的默认一致
        "fitnessMacroDelays": [
            2450, 1550, 1650, 1750, 1780,
            1710, 1750, 1670, 1685, 1605,
            1530, 1480, 1493, 1442, 1438
        ],
        "mapOpacity": 1.0,
        "rotateWithHeading": false,
        "followPlayer": true,
        "autoZoom": false,
        "showAllMarkers": false,
        "lastMapId": "",
        "offFloorStyle": "ghost",
        "autoFloor": true,
        "minimizeToTray": false,
        "sound": true,
        "alertLeadSec": 3,
        "autoUpdateCheck": false,
        "autoUpdatePrerelease": false,
        "lastUpdateCheckAt": "",
        // 和 Electron 版一致：默认开（关掉后 F3 查价不可用、价格也不再后台刷新）
        "ocrEnabled": true,
        "uiScale": 1,
        "autoShowMap": true,
        "goonAlert": true,
        "autoDeleteScreenshots": true,
        "gameMode": "auto",
        "gameModeDefaultRev": 0,
        "markerScale": 0.5,
        "markerGroupScales": {},
        "wantedItems": [],
        "legendCollapsed": [],
        "markerMinSize": 4,
        "markerMaxSize": 13,
        "labelScale": 0.8,
        "markerLabelScale": 1,
        "markerToggles": {
            "spawn_pmc": false, "spawn_scav": false, "spawn_all": false,
            "boss": false, "extract_shared": true, "transit": true,
            "extract_scav": true, "label": false,
            "switch": false, "hazard": false, "weapon": false,
            "loot:safe": true,
            "loose": false, "eftarkov:label": false, "extract_pmc": true,
            "lock": true, "btrStop": true,
            "quest:zone": true, "quest:spot": true,
            "player": true, "trail": true, "anno": true
        },
        "labelToggles": {
            "g-loot": false, "g-hazard": false,
            "g-access": false, "g-threat": false, "g-extract": true
        },
        "quests": {
            "byMode": {
                "regular": { "checked": [], "done": [], "doneSkip": [], "ignored": [] },
                "pve": { "checked": [], "done": [], "doneSkip": [], "ignored": [] },
                "pvps": { "checked": [], "done": [], "doneSkip": [], "ignored": [] }
            },
            "open": true,
            "mapOnly": false,
            "locationOnly": false,
            "checkedOnly": false,
            "taskColors": false,
            "logSync": true,
            "logSyncNotice": { "seen": 0, "never": false },
            "logCutoff": {},
            "filtersRev": 2,
            "showKill": false,
            "showDone": false,
            "peerCheckedOnly": false,
            "trader": "",
            "levelMax": 0,
            "opacity": 0.48,
            "carryOpen": true,
            "showIgnored": false,
            "lineExpanded": [],
            "lineAutoHide": true,
            "lineSingle": false,
            "lineView": "list"
        },
        "story": { "checked": [], "choices": {}, "byMode": {} },
        "hideoutLevelsByMode": { "regular": {}, "pve": {}, "pvps": {} },
        "serverAutoStart": false,
        "serverPort": 8787,
        "room": {
            "enabled": false, "url": "", "port": 8787, "roomId": "",
            "pass": "", "nick": "", "sharePos": true, "shareAnno": true, "shareQuests": false
        }
    })
}

fn default_screenshots_dir() -> String {
    let home = std::env::var("USERPROFILE").unwrap_or_else(|_| "C:\\".into());
    format!("{home}\\Documents\\Escape from Tarkov\\Screenshots")
}

/// 读 JSON 并容忍 UTF-8 BOM（记事本另存会加）。
pub fn read_json(path: &Path) -> Option<Value> {
    let bytes = std::fs::read(path).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    let text = text.trim_start_matches('\u{feff}');
    serde_json::from_str(text).ok()
}

/// 深合并：对象逐键递归，其余一律用 src 覆盖。
pub fn deep_merge(dst: &mut Value, src: &Value) {
    match (dst, src) {
        (Value::Object(d), Value::Object(s)) => {
            for (k, v) in s {
                match d.get_mut(k) {
                    Some(dv) => deep_merge(dv, v),
                    None => {
                        d.insert(k.clone(), v.clone());
                    }
                }
            }
        }
        (d, s) => *d = s.clone(),
    }
}

pub fn load(path: &Path) -> Value {
    let mut v = defaults();
    if let Some(saved) = read_json(path) {
        deep_merge(&mut v, &saved);
    }
    migrate(&mut v);
    v
}

/// 一次性迁移（对齐 Electron `main.js` 的 loadSettings，别删这些标记位）：
///   - `gameModeDefaultRev`：早期把默认模式写成 `pve` 的存档搬回 `auto`
///     （auto 的兜底本来就是 PVE，界面观感不变，但恢复"日志认 PVP/PVPS"的能力）；
///   - `quests.filtersRev`：老存档那三个筛选的出厂值是 true，现在是"一个都不选"。
///     rev=2 之后用户自己勾的不再被改。
fn migrate(v: &mut Value) {
    let rev = v
        .get("gameModeDefaultRev")
        .and_then(|x| x.as_i64())
        .unwrap_or(0);
    if rev != 2 {
        let was_migrated = rev == 1
            || v.get("gameMode").and_then(|x| x.as_str()) == Some("pve");
        if let Some(o) = v.as_object_mut() {
            o.insert("gameModeDefaultRev".into(), json!(2));
        }
        if was_migrated && v.get("gameMode").and_then(|x| x.as_str()) == Some("pve") {
            v["gameMode"] = json!("auto");
        }
    }
    let q_rev = v
        .pointer("/quests/filtersRev")
        .and_then(|x| x.as_i64())
        .unwrap_or(0);
    if q_rev < 2 {
        if let Some(q) = v.get_mut("quests").and_then(|x| x.as_object_mut()) {
            q.insert("filtersRev".into(), json!(2));
            // 只搬"恰好还是老出厂值（三个全 true）"的存档，用户自己勾过的组合不动
            let all_true = ["mapOnly", "locationOnly", "checkedOnly"]
                .iter()
                .all(|k| q.get(*k).and_then(|x| x.as_bool()).unwrap_or(false));
            if all_true {
                for k in ["mapOnly", "locationOnly", "checkedOnly"] {
                    q.insert(k.into(), json!(false));
                }
            }
        }
    }
}

/// 原子写：先写 .tmp 再 rename，避免掉电/杀进程留下半个 JSON。
pub fn save(path: &Path, value: &Value) {
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let tmp = path.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".into());
    if std::fs::write(&tmp, text).is_ok() {
        if std::fs::rename(&tmp, path).is_err() {
            let _ = std::fs::copy(&tmp, path);
            let _ = std::fs::remove_file(&tmp);
        }
    }
}

pub fn save_async(path: std::path::PathBuf, value: Value) {
    std::thread::spawn(move || save(&path, &value));
}

pub fn s<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(|x| x.as_str()).unwrap_or("")
}

pub fn b(v: &Value, key: &str, dflt: bool) -> bool {
    v.get(key).and_then(|x| x.as_bool()).unwrap_or(dflt)
}

/// uiScale 夹到 [0.8, 1.5]（和 Electron 版一致）
pub fn clamp_ui_scale(v: &mut Value) {
    if let Some(x) = v.get("uiScale").and_then(|x| x.as_f64()) {
        let c = x.clamp(0.8, 1.5);
        v["uiScale"] = json!(c);
    }
}
