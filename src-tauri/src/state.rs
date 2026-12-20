//! 应用状态（对应 Electron 版 main.js 里的 `state` 对象）与广播。

use crate::maps::Maps;
use crate::settings;
use serde_json::{json, Map, Value};
use std::path::PathBuf;
use std::sync::{Mutex, RwLock};
use tauri::{AppHandle, Emitter, Manager};

pub struct AppState {
    pub data_root: PathBuf,
    pub app_data: PathBuf,
    pub settings_path: PathBuf,
    pub annotations_path: PathBuf,
    pub settings: Mutex<Value>,
    pub state: Mutex<Map<String, Value>>,
    pub maps: RwLock<Option<Maps>>,
    pub annotations: Mutex<Value>,
}

fn initial_state() -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("mapId".into(), Value::Null);
    m.insert("mapKey".into(), Value::Null);
    m.insert("floor".into(), json!("auto"));
    m.insert("position".into(), Value::Null);
    m.insert("quaternion".into(), Value::Null);
    m.insert("headingDeg".into(), Value::Null);
    m.insert("positionAt".into(), Value::Null);
    m.insert("trail".into(), json!([]));
    m.insert("lastMapSource".into(), Value::Null);
    m.insert("logSummary".into(), Value::Null);
    m.insert("mapsVersion".into(), Value::Null);
    m.insert("appVersion".into(), json!(env!("CARGO_PKG_VERSION")));
    // 构建时间（设置页"构建 …"那一行）：由 build.rs 写进编译期环境变量
    m.insert(
        "buildStamp".into(),
        json!(option_env!("AQUAMAP_BUILD_STAMP").unwrap_or("")),
    );
    m.insert("annosAt".into(), Value::Null);
    m.insert("autoShotStatus".into(), Value::Null);
    m.insert("ocrHotkey".into(), Value::Null);
    m.insert("autoShotHotkey".into(), Value::Null);
    m.insert("raidAlert".into(), Value::Null);
    m.insert("gameMode".into(), json!("pve"));
    m.insert("gameModeSource".into(), Value::Null);
    m.insert("gameModeLogs".into(), Value::Null);
    m.insert("gameModeDetail".into(), Value::Null);
    m
}

impl AppState {
    pub fn new(data_root: PathBuf, app_data: PathBuf) -> AppState {
        let settings_path = app_data.join("settings.json");
        let annotations_path = app_data.join("annotations.json");
        let settings = settings::load(&settings_path);
        let annotations = settings::read_json(&annotations_path).unwrap_or_else(|| json!({}));
        AppState {
            data_root,
            app_data,
            settings_path,
            annotations_path,
            settings: Mutex::new(settings),
            state: Mutex::new(initial_state()),
            maps: RwLock::new(None),
            annotations: Mutex::new(annotations),
        }
    }

    /// 只带 state 本身（map:select 这类返回值和 Electron 版一致）
    pub fn snapshot(&self) -> Value {
        Value::Object(self.state.lock().unwrap().clone())
    }

    /// 广播给渲染层的完整 payload（state + config + 环境字段）
    pub fn payload(&self, app: &AppHandle) -> Value {
        let mut map = self.state.lock().unwrap().clone();
        map.insert("config".into(), self.settings.lock().unwrap().clone());
        map.insert("room".into(), crate::room::snapshot());
        map.insert("server".into(), crate::server::state());
        // 显示器列表（设置页"小地图放在哪块屏"的下拉框）：
        // id 用系统设备名（Windows 是 `\\.\DISPLAY1`），Electron 的数字 display id 在
        // Tauri 这边拿不到，旧配置里存的数字 id 匹配不上就退回"跟随窗口位置"。
        map.insert("displays".into(), crate::windows::displays(app));
        // 新手引导要用：数据目录在哪、索引到几张图
        map.insert(
            "dataRoot".into(),
            json!(self.data_root.to_string_lossy().to_string()),
        );
        map.insert(
            "mapCount".into(),
            json!(self
                .maps
                .read()
                .ok()
                .and_then(|g| g.as_ref().map(|m| m.len()))
                .unwrap_or(0)),
        );
        // Electron 版的沙箱兜底字段：Tauri/WebView2 没有这套机制，固定"正常"
        map.insert("sandboxFallback".into(), json!(false));
        map.insert("miniOpaque".into(), json!(false));
        map.insert("sandboxTrouble".into(), Value::Null);
        Value::Object(map)
    }

    /// 把 patch 合并进 state；mapId 变化时顺手记住 lastMapId（下次启动恢复）
    pub fn patch(&self, patch: &Value) {
        let Some(obj) = patch.as_object() else { return };
        {
            let mut st = self.state.lock().unwrap();
            for (k, v) in obj {
                st.insert(k.clone(), v.clone());
            }
        }
        if let Some(mid) = obj.get("mapId").and_then(|v| v.as_str()) {
            let mut snapshot = None;
            {
                let mut cfg = self.settings.lock().unwrap();
                if cfg.get("lastMapId").and_then(|v| v.as_str()) != Some(mid) {
                    cfg["lastMapId"] = json!(mid);
                    snapshot = Some(cfg.clone());
                }
            }
            if let Some(v) = snapshot {
                settings::save_async(self.settings_path.clone(), v);
            }
        }
    }
}

/// 广播整个 state（对应 Electron 版的 broadcast）
pub fn broadcast(app: &AppHandle) {
    let payload = app.state::<AppState>().payload(app);
    let _ = app.emit("state", payload);
}

/// 合并 patch 后广播
pub fn update(app: &AppHandle, patch: Value) {
    app.state::<AppState>().patch(&patch);
    broadcast(app);
}
