//! 唯一的 Tauri 命令：api_call(cmd, args)。
//!
//! 前端 bridge.js 把 window.api.* 全量映射到 `invoke('api_call', { cmd, args })`，
//! 这里用一张 match 表分发，等价于 Electron 版 preload + ipcMain.handle 那一层。
//! 没实现的命令返回 null 并在 stderr 打一行（每个命令只打一次）。

use crate::hotkeys;
use crate::keys;
use crate::maps::Maps;
use crate::parse;
use crate::ocrprice;
use crate::paths;
use crate::questlog;
use crate::update;
use crate::settings;
use crate::state::{self, AppState};
use crate::watch;
use crate::windows;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::DialogExt;

fn arg(args: &[Value], i: usize) -> Value {
    args.get(i).cloned().unwrap_or(Value::Null)
}

fn arg_str(args: &[Value], i: usize) -> String {
    args.get(i)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

fn warn_unimplemented(cmd: &str) {
    static SEEN: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    let set = SEEN.get_or_init(|| Mutex::new(HashSet::new()));
    if let Ok(mut g) = set.lock() {
        if g.insert(cmd.to_string()) {
            eprintln!("[api_call] Tauri 版未实现：{cmd}（返回 null）");
        }
    }
}

fn has_session_dirs(dir: &Path) -> bool {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return false;
    };
    let re = regex::Regex::new(r"^log_\d{4}\.\d{1,2}\.\d{1,2}_\d{1,2}-\d{1,2}-\d{1,2}_").unwrap();
    for e in rd.filter_map(|x| x.ok()) {
        if !e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            continue;
        }
        if re.is_match(&e.file_name().to_string_lossy()) {
            return true;
        }
    }
    false
}

/// 用户选错层级（选了游戏根目录 / build）时，往下找真正有会话的那一层
fn resolve_logs_root(cur: &Path) -> Option<PathBuf> {
    if has_session_dirs(cur) {
        return Some(cur.to_path_buf());
    }
    let guesses = [
        cur.join("build").join("Logs"),
        cur.join("Logs"),
        cur.join("..").join("Logs"),
        cur.join("..").join("build").join("Logs"),
    ];
    guesses
        .into_iter()
        .find(|p| has_session_dirs(p))
}

/// 设置里的 gameMode（auto/regular/pve/pvps）-> economy-dump 的价格模式键
fn game_mode_for_price(mode: &str) -> &str {
    match mode {
        "pve" | "pvps" | "regular" => mode,
        _ => "regular",
    }
}

pub(crate) fn app_log(app: &AppHandle, msg: &str) {
    let st = app.state::<AppState>();
    let file = st.app_data.join("app.log");
    let line = format!("{} {}\n", chrono_like_now(), msg);
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(file)
    {
        let _ = f.write_all(line.as_bytes());
    }
}

/// 不引入 chrono：本地时间直接用系统命令太贵，这里只写 epoch 秒 + 可读的 UTC 时间
fn chrono_like_now() -> String {
    let ms = watch::now_ms();
    format!("[epoch_ms={ms}]")
}

fn open_in_explorer(target: &str) -> Result<(), String> {
    let p = Path::new(target);
    if !p.exists() {
        return Err(format!("路径不存在：{target}"));
    }
    let res = if p.is_dir() {
        std::process::Command::new("explorer").arg(target).spawn()
    } else {
        std::process::Command::new("explorer")
            .arg(format!("/select,{target}"))
            .spawn()
    };
    res.map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn api_call(app: AppHandle, cmd: String, args: Vec<Value>) -> Value {
    match cmd.as_str() {
        // ---------------- 状态 / 配置 ----------------
        "state:get" => app.state::<AppState>().payload(&app),

        "config:get" => app.state::<AppState>().settings.lock().unwrap().clone(),

        "config:set" => {
            let patch = arg(&args, 0);
            let path = {
                let st = app.state::<AppState>();
                let mut cfg = st.settings.lock().unwrap();
                settings::deep_merge(&mut cfg, &patch);
                settings::clamp_ui_scale(&mut cfg);
                // 健身宏延迟只认 15 个 0~60000 的整数（手改 settings.json 塞垃圾值整组回默认）
                let delays = crate::fitness::normalize_delays(cfg.get("fitnessMacroDelays"));
                cfg["fitnessMacroDelays"] = json!(delays);
                let snapped = cfg.clone();
                settings::save_async(st.settings_path.clone(), snapped.clone());
                snapped
            };
            state::broadcast(&app);
            // 热键类配置改了就重注册（F6 / 大地图 / 雷达大小键）
            let hotkey_keys = [
                "miniHotkey",
                "bigMapHotkey",
                "miniSizeHotkeys",
                "miniSizeUpHotkey",
                "miniSizeDownHotkey",
                "autoShotHotkey",
            ];
            if patch.as_object().map(|o| o.keys().any(|k| hotkey_keys.contains(&k.as_str()))).unwrap_or(false) {
                hotkeys::register_all(&app);
            }
            // 定时自动截图：开关 / 键 / 间隔 / 截图目录变了就重新应用
            if patch.get("autoShot").is_some() || patch.get("screenshotsPath").is_some() {
                crate::autoshot::apply(&app);
            }
            // 小地图换屏：已经开着的雷达立刻挪过去
            if patch.get("miniDisplayId").is_some() {
                crate::windows::apply_mini_display(&app);
            }
            // 战局流程开关（自动开小地图 / 提示音提前量 / 三狗提醒）：状态机复位重来
            if patch.get("autoShowMap").is_some()
                || patch.get("alertLeadSec").is_some()
                || patch.get("goonAlert").is_some()
            {
                crate::events::apply(&app);
            }
            // 自动健身宏：开关 / 热键 / 延迟变了就重读配置，并把注册状态推回设置页
            if patch.get("fitnessMacroEnabled").is_some()
                || patch.get("fitnessMacroHotkey").is_some()
                || patch.get("fitnessMacroDelays").is_some()
            {
                crate::fitness::apply(&app);
                crate::fitness::publish_state(&app);
            }
            // 游戏模式（auto/regular/pve/pvps）：重新判定并广播"当前生效"
            if patch.get("gameMode").is_some() {
                crate::mode::refresh(&app);
            }
            // 小地图总开关：关掉就销毁雷达窗口，打开就建回来
            if let Some(on) = patch.get("miniRadar").and_then(|v| v.as_bool()) {
                if on {
                    windows::ensure_mini(&app);
                } else {
                    windows::destroy_mini(&app);
                }
            }
            // 房间联机 / 本机服务端：配置一改就按新配置连/断、起/停
            if patch.get("room").is_some() {
                crate::room::apply(&app);
            }
            if let Some(port) = patch.get("serverPort").and_then(|v| v.as_i64()) {
                if crate::server::running() {
                    crate::server::stop();
                    crate::server::start(port as u16);
                }
            }
            if let Some(on) = patch.get("serverAutoStart").and_then(|v| v.as_bool()) {
                if on {
                    let port = app
                        .state::<AppState>()
                        .settings
                        .lock()
                        .unwrap()
                        .get("serverPort")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(8787);
                    if !crate::server::running() {
                        crate::server::start(port as u16);
                    }
                } else {
                    crate::server::stop();
                }
            }
            path
        }

        "app:log" => {
            let msg = arg_str(&args, 0);
            app_log(&app, &msg);
            Value::Null
        }

        // ---------------- 地图 / 楼层 ----------------
        "map:list" => {
            let st = app.state::<AppState>();
            let guard = st.maps.read().unwrap();
            guard.as_ref().map(|m| m.list()).unwrap_or(json!([]))
        }

        "map:select" => {
            let sel = arg(&args, 0);
            select_map(&app, &sel, false);
            app.state::<AppState>().snapshot()
        }

        "map:goto" => {
            let sel = arg(&args, 0);
            select_map(&app, &sel, true);
            app.state::<AppState>().snapshot()
        }

        "floor:set" => {
            let floor = arg(&args, 0);
            state::update(&app, json!({ "floor": floor }));
            app.state::<AppState>().snapshot()
        }

        "right-pin:set" => {
            let pin = arg(&args, 0);
            let raw: Vec<Value> = pin
                .get("path")
                .and_then(|p| p.as_array())
                .cloned()
                .unwrap_or_else(|| vec![pin.clone()]);
            let pts: Vec<Value> = raw
                .into_iter()
                .filter(|p| p.get("x").and_then(|v| v.as_f64()).is_some()
                    && p.get("z").and_then(|v| v.as_f64()).is_some())
                .map(|p| json!({ "x": p["x"], "z": p["z"] }))
                .collect();
            let right = if pts.is_empty() {
                Value::Null
            } else {
                let last = pts.last().cloned().unwrap_or(Value::Null);
                json!({ "x": last["x"], "z": last["z"], "path": pts })
            };
            state::update(&app, json!({ "rightPin": right }));
            json!(true)
        }

        // ---------------- 标注 ----------------
        "annotations:get" => app.state::<AppState>().annotations.lock().unwrap().clone(),

        "annotations:set" => {
            let data = arg(&args, 0);
            let path = {
                let st = app.state::<AppState>();
                {
                    let mut a = st.annotations.lock().unwrap();
                    *a = data.clone();
                }
                st.annotations_path.clone()
            };
            settings::save_async(path, data.clone());
            state::update(&app, json!({ "annosAt": watch::now_ms() }));
            data
        }

        // ---------------- 目录 / 工具 ----------------
        "path:exists" => {
            let p = arg_str(&args, 0);
            json!(Path::new(&p).exists())
        }

        "path:probe-logs" => {
            let p = arg_str(&args, 0);
            let cur = Path::new(&p);
            if p.trim().is_empty() || !cur.is_dir() {
                return json!({ "exists": false, "hasSessions": false, "fixed": Value::Null });
            }
            match resolve_logs_root(cur) {
                Some(hit) if hit == cur => {
                    json!({ "exists": true, "hasSessions": true, "fixed": Value::Null })
                }
                Some(hit) => json!({
                    "exists": true,
                    "hasSessions": false,
                    "fixed": hit.to_string_lossy(),
                }),
                None => json!({ "exists": true, "hasSessions": false, "fixed": Value::Null }),
            }
        }

        "util:pick-folder" => {
            let opts = arg(&args, 0);
            let title = opts
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("选择文件夹")
                .to_string();
            let picked = app.dialog().file().set_title(title.clone()).blocking_pick_folder();
            match picked {
                Some(fp) => match fp.into_path() {
                    Ok(p) => json!({ "path": p.to_string_lossy() }),
                    Err(e) => {
                        eprintln!("[dialog] 路径解析失败：{e}");
                        Value::Null
                    }
                },
                None => Value::Null,
            }
        }

        "util:open-path" => {
            let p = arg_str(&args, 0);
            if p.trim().is_empty() {
                return json!({ "error": "路径是空的：先点「选择文件夹…」选一个目录" });
            }
            match open_in_explorer(&p) {
                Ok(_) => json!({ "ok": true }),
                Err(e) => json!({ "error": e }),
            }
        }

        "util:open-external" => {
            let u = arg_str(&args, 0);
            if !u.to_lowercase().starts_with("https://") {
                return json!(false);
            }
            let _ = std::process::Command::new("rundll32")
                .args(["url.dll,FileProtocolHandler", &u])
                .spawn();
            json!(true)
        }

        "util:pick-screenshot" => {
            if let Some((pos, name, path)) = watch::latest_screenshot(&app) {
                watch::apply_position(&app, &pos, &name, &path);
                json!({ "ok": true, "file": name })
            } else {
                json!({ "error": "截图目录里没有能解析出坐标的 PNG（文件名要带 x, y, z 和四元数）" })
            }
        }

        "diag:open" => {
            // 「打开诊断目录」：先归档一份证据包再打开（原版 diag-archive.js 的等价物）
            let r = crate::diag::archive(&app);
            let path = r
                .get("path")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| app.state::<AppState>().app_data.to_string_lossy().to_string());
            let _ = open_in_explorer(&path);
            json!({ "ok": true, "path": path, "detail": r })
        }

        // ---------------- 小地图雷达 / 大地图 / 资料库 ----------------
        "mini:toggle" => json!(windows::toggle_mini(&app)),

        "mini:ensure" => {
            windows::ensure_mini(&app);
            json!(true)
        }

        "mini:status" => windows::mini_status(&app),

        "mini:ping" => json!(true),

        // 点击穿透：整窗生效（Electron 版是逐区域，这里没有 region 命中测试，
        // 所以默认按设置 miniClickThrough=true 整窗穿透，雷达只当"显示"用）
        "mini:click-through" => {
            let on = arg(&args, 0).as_bool().unwrap_or(true);
            if let Some(w) = app.get_webview_window("mini") {
                let _ = w.set_ignore_cursor_events(on);
            }
            {
                let st = app.state::<AppState>();
                let mut cfg = st.settings.lock().unwrap();
                cfg["miniClickThrough"] = json!(on);
                let snap = cfg.clone();
                let path = st.settings_path.clone();
                drop(cfg);
                settings::save_async(path, snap);
            }
            json!(true)
        }

        "mini:opacity" => {
            // Tauri 2 稳定 API 没有 set_opacity；透明度由渲染层的 CSS 决定，
            // 这里只把值记进配置，下次建窗/刷新时渲染层会读它。
            let v = arg(&args, 0);
            let st = app.state::<AppState>();
            let mut cfg = st.settings.lock().unwrap();
            cfg["miniOpacity"] = v;
            let snap = cfg.clone();
            let path = st.settings_path.clone();
            drop(cfg);
            settings::save_async(path, snap);
            json!(true)
        }

        "mini:resize-by" => {
            let d = arg(&args, 0).as_f64().unwrap_or(0.0);
            json!(windows::resize_mini_by(&app, d))
        }

        "mini:resize" => {
            let scale = arg(&args, 0).as_f64().unwrap_or(1.0);
            windows::set_mini_size(&app, 220.0 * scale);
            json!(true)
        }

        // 拖动雷达：直接交给系统拖窗（比 Electron 版轮询光标简单且跟手）
        "mini:drag-start" => {
            if let Some(w) = app.get_webview_window("mini") {
                let _ = w.start_dragging();
            }
            Value::Null
        }

        // Ctrl+拖动：主进程轮询真实光标，把绝对坐标推给渲染层自己算 Delta
        "mini:pan-start" => windows::start_pan(&app),

        "mini:pan-end" => {
            windows::end_pan(&app);
            Value::Null
        }

        "mini:ctrl-state" => windows::ctrl_state(),

        "mini:probe" => {
            let msg = arg(&args, 0);
            eprintln!("[mini] probe {}", msg);
            Value::Null
        }

        // 雷达里的两个小区域：整窗穿透时只有这里恢复交互
        "mini:unlock-rect" => {
            windows::set_lock_rect(&arg(&args, 0));
            Value::Null
        }

        "mini:center-rect" => {
            windows::set_center_rect(&arg(&args, 0));
            Value::Null
        }

        "mini:drag-end" => Value::Null,

        "mini:set-size-hotkeys" => {
            let p = arg(&args, 0);
            {
                let st = app.state::<AppState>();
                let mut cfg = st.settings.lock().unwrap();
                if let Some(v) = p.get("up").and_then(|v| v.as_str()) {
                    cfg["miniSizeUpHotkey"] = json!(v);
                }
                if let Some(v) = p.get("down").and_then(|v| v.as_str()) {
                    cfg["miniSizeDownHotkey"] = json!(v);
                }
                let snap = cfg.clone();
                let path = st.settings_path.clone();
                drop(cfg);
                settings::save_async(path, snap);
            }
            hotkeys::register_all(&app);
            let cfg = app.state::<AppState>().settings.lock().unwrap().clone();
            json!({
                "up": settings::s(&cfg, "miniSizeUpHotkey"),
                "down": settings::s(&cfg, "miniSizeDownHotkey"),
            })
        }

        "bigmap:toggle" => json!(windows::toggle_bigmap(&app)),

        "bigmap:close" => json!(windows::close_bigmap(&app)),

        "bigmap:set-hotkey" => {
            let accel = arg_str(&args, 0);
            {
                let st = app.state::<AppState>();
                let mut cfg = st.settings.lock().unwrap();
                cfg["bigMapHotkey"] = json!(accel);
                let snap = cfg.clone();
                let path = st.settings_path.clone();
                drop(cfg);
                settings::save_async(path, snap);
            }
            hotkeys::register_all(&app);
            json!({ "accel": accel, "ok": true })
        }

        "library:open" => json!(windows::open_library(&app, &arg(&args, 0))),

        // ---------------- 改枪指南 ----------------
        "gunsmith:open" => json!(crate::gunsmith::open(&app)),

        "gunsmith:search" => {
            let (data_root, mode) = {
                let st = app.state::<AppState>();
                let cfg = st.settings.lock().unwrap();
                (st.data_root.clone(), settings::s(&cfg, "gameMode").to_string())
            };
            crate::gunsmith::search(&data_root, game_mode_for_price(&mode), &arg_str(&args, 0))
        }

        "gunsmith:build" => {
            let (data_root, mode) = {
                let st = app.state::<AppState>();
                let cfg = st.settings.lock().unwrap();
                (st.data_root.clone(), settings::s(&cfg, "gameMode").to_string())
            };
            crate::gunsmith::build(&data_root, game_mode_for_price(&mode), &arg_str(&args, 0))
        }

        "view:sync" => {
            windows::sync_viewport(&app, arg(&args, 0));
            Value::Null
        }

        "state:sync-mini" => app.state::<AppState>().payload(&app),

        // ---------------- 任务日志识别 ----------------
        "quest:log-sync" => questlog::sync_now(&app),

        "ocr:last" => ocrprice::last(),

        "ocr:hide" => {
            if let Some(w) = app.get_webview_window("ocr") {
                let _ = w.hide();
            }
            Value::Null
        }

        "ocr:resize" => {
            let h = arg(&args, 0).as_f64().unwrap_or(0.0);
            ocrprice::resize(&app, h);
            Value::Null
        }

        "quest:clear-all" => {
            let now = watch::now_ms();
            {
                let st = app.state::<AppState>();
                let mut cfg = st.settings.lock().unwrap();
                cfg["quests"]["logClearedAt"] =
                    json!({ "regular": now, "pve": now, "pvps": now });
                let snap = cfg.clone();
                let path = st.settings_path.clone();
                drop(cfg);
                settings::save_async(path, snap);
            }
            questlog::sync_now(&app);
            json!({ "ok": true, "at": now })
        }

        "quest:log-cutoff" => {
            let msg = arg(&args, 0);
            let mode = msg.get("mode").and_then(|v| v.as_str()).unwrap_or("pve").to_string();
            let at = msg.get("at").cloned().unwrap_or(Value::Null);
            {
                let st = app.state::<AppState>();
                let mut cfg = st.settings.lock().unwrap();
                if !cfg["quests"].is_object() {
                    cfg["quests"] = json!({});
                }
                if !cfg["quests"]["logCutoff"].is_object() {
                    cfg["quests"]["logCutoff"] = json!({});
                }
                if at.is_null() {
                    if let Some(obj) = cfg["quests"]["logCutoff"].as_object_mut() {
                        obj.remove(&mode);
                    }
                } else {
                    cfg["quests"]["logCutoff"][mode.as_str()] = at.clone();
                }
                let snap = cfg.clone();
                let path = st.settings_path.clone();
                drop(cfg);
                settings::save_async(path, snap);
            }
            let p = questlog::sync_now(&app);
            // 「删除转生前的日志」（不可恢复）：只有用户明确点那个按钮才带 deleteFiles
            let mut deleted = 0usize;
            if msg.get("deleteFiles").and_then(|v| v.as_bool()).unwrap_or(false) {
                if let Some(cut) = at.as_i64() {
                    let root = {
                        let st = app.state::<AppState>();
                        let cfg = st.settings.lock().unwrap();
                        settings::s(&cfg, "logsPath").to_string()
                    };
                    if !root.is_empty() {
                        deleted = questlog::delete_sessions_before(std::path::Path::new(&root), cut);
                    }
                }
            }
            json!({ "ok": true, "mode": mode, "at": at, "progress": p, "deleted": deleted })
        }

        "quest:prestige-deny" => {
            let msg = arg(&args, 0);
            let mode = msg.get("mode").and_then(|v| v.as_str()).unwrap_or("pve").to_string();
            let at = msg.get("at").cloned().unwrap_or(Value::Null);
            {
                let st = app.state::<AppState>();
                let mut cfg = st.settings.lock().unwrap();
                if !cfg["quests"]["prestigeDenied"].is_object() {
                    cfg["quests"]["prestigeDenied"] = json!({});
                }
                cfg["quests"]["prestigeDenied"][mode.as_str()] = at.clone();
                let snap = cfg.clone();
                let path = st.settings_path.clone();
                drop(cfg);
                settings::save_async(path, snap);
            }
            json!({ "ok": true, "mode": mode, "at": at })
        }

        // ---------------- 资料库：钥匙 / 藏身处 ----------------
        "keys:info" => {
            let id = arg_str(&args, 0);
            let mode = arg_str(&args, 1);
            let st = app.state::<AppState>();
            let data_root = st.data_root.clone();
            let settings_snapshot = st.settings.lock().unwrap().clone();
            let guard = st.maps.read().unwrap();
            match guard.as_ref() {
                Some(m) => keys::key_info(&data_root, m.raw_maps(), &id, &mode, &settings_snapshot),
                None => json!({
                    "name": null, "usage": [], "groups": [], "locations": [],
                    "spawnLocations": [], "spawns": [], "fixedSpawns": [],
                    "acquire": { "traders": [], "flea": null, "avg24": null, "barters": [] },
                    "tasks": [], "hideout": [], "fandom": null,
                }),
            }
        }

        "keys:map-index" => {
            let st = app.state::<AppState>();
            let guard = st.maps.read().unwrap();
            match guard.as_ref() {
                Some(m) => keys::map_index(m.raw_maps()),
                None => json!({}),
            }
        }

        "hideout:facilities" => keys::hideout_facilities(&app.state::<AppState>().data_root.clone()),

        // ---------------- 已识别但暂未实现（返回空值，前端有兜底） ----------------
        // ---------------- 自动更新（检查 + 打开发布页） ----------------
        "update:status" => update::state(),

        "update:check" => {
            let force = arg(&args, 0)
                .get("force")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            update::check_async(&app, force);
            update::state()
        }

        "update:download" => update::not_supported(&app, "download"),

        "update:apply" => update::not_supported(&app, "apply"),

        "update:open-page" => {
            let url = update::state()
                .get("url")
                .and_then(|v| v.as_str())
                .unwrap_or(update::RELEASES_PAGE)
                .to_string();
            let _ = std::process::Command::new("rundll32")
                .args(["url.dll,FileProtocolHandler", &url])
                .spawn();
            Value::Null
        }
        // ---------------- 房间联机 / 本机服务端 ----------------
        "room:test" => {
            let cfg = arg(&args, 0);
            let url = cfg.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let port = cfg.get("port").and_then(|v| v.as_i64()).unwrap_or(8787);
            crate::room::probe(&url, port)
        }

        "room:status" => crate::room::status(),

        "room:reconnect" => {
            crate::room::reconnect(&app);
            crate::room::status()
        }

        "room:leave" => {
            crate::room::leave(&app);
            crate::room::status()
        }

        "room:anno" => json!(crate::room::anno(&app, &arg(&args, 0))),

        "server:status" => crate::server::state(),

        "server:start" => {
            let port = arg(&args, 0)
                .get("port")
                .and_then(|v| v.as_i64())
                .unwrap_or(8787);
            crate::server::start(port as u16)
        }

        "server:stop" => crate::server::stop(),

        // ---------------- 截图添加任务 ----------------
        "quest-shot:start" => crate::questshot::start(&app, &arg_str(&args, 0)),

        "quest-shot:stop" => crate::questshot::stop(&app),

        "quest-shot:state" => crate::questshot::state(),

        "quest-shot:remove" => crate::questshot::remove(&app, &arg_str(&args, 0)),

        // 识别是重活（逐张 OCR + 逐行 OCR），放阻塞线程，别占住 async 运行时
        "quest-shot:ocr" => {
            let a = app.clone();
            match tauri::async_runtime::spawn_blocking(move || crate::questshot::ocr(&a)).await {
                Ok(v) => v,
                Err(e) => json!({ "ok": false, "error": format!("识别线程失败：{e}") }),
            }
        }

        // ---------------- 三狗追踪（联网） ----------------
        "goon:reports" => {
            let a = app.clone();
            match tauri::async_runtime::spawn_blocking(move || crate::goon::reports(&a)).await {
                Ok(v) => v,
                Err(e) => json!({
                    "at": Value::Null,
                    "error": format!("拉取线程失败：{e}"),
                    "hit": false,
                    "reports": [],
                }),
            }
        }

        // ---------------- 跳蚤价刷新（联网） ----------------
        "data:refresh" => {
            let a = app.clone();
            match tauri::async_runtime::spawn_blocking(move || crate::econ::refresh(&a)).await {
                Ok(v) => v,
                Err(e) => json!({
                    "ok": false,
                    "pricesUpdated": false,
                    "busy": false,
                    "error": format!("刷新线程失败：{e}"),
                }),
            }
        }

        other => {
            warn_unimplemented(other);
            Value::Null
        }
    }
}

/// map:select / map:goto 共用：换图 +（可选）把视野对准某个坐标
fn select_map(app: &AppHandle, sel: &Value, focus: bool) {
    let st = app.state::<AppState>();
    let key = sel.get("key").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let id = sel.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let detail = {
        let guard = st.maps.read().unwrap();
        let Some(m) = guard.as_ref() else { return };
        let d = if !key.is_empty() {
            m.detail_by_key(&key)
        } else {
            m.detail_by_id(&id)
        };
        d.cloned()
    };
    let Some(d) = detail else { return };
    let new_id = d.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let new_key = d.get("key").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let cur = st
        .state
        .lock()
        .unwrap()
        .get("mapId")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let changed = cur.as_deref() != Some(new_id.as_str());
    let mut patch: serde_json::Map<String, Value> = serde_json::Map::new();
    patch.insert("mapId".into(), json!(new_id.clone()));
    patch.insert("mapKey".into(), json!(new_key));
    patch.insert("floor".into(), json!("auto"));
    patch.insert("lastMapSource".into(), json!("manual"));
    if changed {
        patch.insert("trail".into(), json!([]));
        patch.insert("position".into(), Value::Null);
        patch.insert("quaternion".into(), Value::Null);
        patch.insert("headingDeg".into(), Value::Null);
        patch.insert("positionAt".into(), Value::Null);
        patch.insert("lastFile".into(), Value::Null);
    }
    state::update(app, Value::Object(patch));

    if focus {
        if let (Some(x), Some(z)) = (
            sel.get("x").and_then(|v| v.as_f64()),
            sel.get("z").and_then(|v| v.as_f64()),
        ) {
            let _ = app.emit(
                "map:focus",
                json!({ "mapId": new_id, "x": x, "z": z }),
            );
        }
    }
}

/// 启动时加载地图索引（setup 里调用一次）
pub fn load_maps(app: &AppHandle) -> Result<usize, String> {
    let st = app.state::<AppState>();
    let dump = st.data_root.join("maps-dump.json");
    let maps = Maps::load(&dump, &st.data_root)?;
    let n = maps.len();
    *st.maps.write().unwrap() = Some(maps);
    Ok(n)
}

/// --needs-test：打印一件物品的"任务 / 藏身处 / 剧情"需求（和查价浮窗同一套查询）。
/// 藏身处按当前模式的设施等级过滤：`hideoutLevelsByMode[mode][模块]` = 已建到的等级，0 = 没建。
pub fn needs_test(query: &str, mode: &str) -> i32 {
    let data_root = paths::data_root();
    // 用真实配置（藏身处等级就在里面）；文件不存在时 load 会退回出厂值
    let cfg = crate::settings::load(&paths::app_data_root().join("settings.json"));
    let Some(v) = crate::keys::find_item(&data_root, query, mode) else {
        println!("[needs] 没匹配到「{query}」");
        return 2;
    };
    let id = v.get("id").and_then(|x| x.as_str()).unwrap_or("").to_string();
    let tasks = crate::keys::task_needs(&data_root, &cfg, mode, &id);
    let hideout = crate::keys::hideout_needs(&data_root, &cfg, mode, &id);
    let story = crate::keys::storyline_needs(&data_root, &cfg, mode, &id);
    println!(
        "[needs] {} ({id}) mode={mode}",
        v.get("name").and_then(|x| x.as_str()).unwrap_or("?")
    );
    println!("[needs] 任务 {} 条", tasks.len());
    for t in tasks.iter().take(5) {
        println!("  - {}", serde_json::to_string(t).unwrap_or_default());
    }
    println!("[needs] 藏身处 {} 条", hideout.len());
    for h in hideout.iter().take(8) {
        println!("  - {}", serde_json::to_string(h).unwrap_or_default());
    }
    println!("[needs] 剧情 {} 条", story.len());
    for s in story.iter().take(5) {
        println!("  - {}", serde_json::to_string(s).unwrap_or_default());
    }
    println!(
        "[needs] 汇总 {}",
        crate::keys::summarize_needs(&tasks, &hideout, &story)
    );
    0
}

/// --selftest 用：不启动窗口，只验证数据 / 解析逻辑
pub fn selftest() -> i32 {
    let data_root = paths::data_root();
    let app_data = paths::app_data_root();
    println!("data_root = {}", data_root.display());
    println!("app_data  = {}", app_data.display());

    match Maps::load(&data_root.join("maps-dump.json"), &data_root) {
        Ok(m) => {
            println!("maps      = {} 张", m.len());
            let list = m.list();
            if let Some(arr) = list.as_array() {
                let preview: Vec<String> = arr
                    .iter()
                    .take(5)
                    .map(|x| {
                        format!(
                            "{} ({}) svg={}",
                            x.get("name").and_then(|v| v.as_str()).unwrap_or("?"),
                            x.get("key").and_then(|v| v.as_str()).unwrap_or("?"),
                            x.get("hasSvg").and_then(|v| v.as_bool()).unwrap_or(false)
                        )
                    })
                    .collect();
                println!("前 5 张    = {}", preview.join(" / "));
            }
            for code in ["factory4_day", "bigmap", "Interchange", "Icebreaker", "woods"] {
                let hit = m
                    .by_raid_code(code)
                    .and_then(|d| d.get("key"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("<未识别>");
                println!("识别 {code:14} -> {hit}");
            }
            // 钥匙 / 藏身处数据层（资料库页面用）
            let usage = keys::build_usage_index(m.raw_maps());
            println!("钥匙索引  = {} 把（按 detail.locks 建立）", usage.len());
            if let Some((key_id, list)) = usage.iter().max_by_key(|(_, v)| v.len()) {
                let info = keys::key_info(&data_root, m.raw_maps(), key_id, "pve", &Value::Null);
                println!(
                    "样例钥匙  = {key_id} 使用点 {} 个 / 涉及 {} 张图 / 固定刷点 {} 处 / 商人价 {} 条 / 交换 {} 条",
                    list.len(),
                    info.get("groups").and_then(|g| g.as_array()).map(|a| a.len()).unwrap_or(0),
                    info.get("fixedSpawns").and_then(|g| g.as_array()).map(|a| a.len()).unwrap_or(0),
                    info.pointer("/acquire/traders").and_then(|g| g.as_array()).map(|a| a.len()).unwrap_or(0),
                    info.pointer("/acquire/barters").and_then(|g| g.as_array()).map(|a| a.len()).unwrap_or(0),
                );
            }
            let facilities = keys::hideout_facilities(&data_root);
            println!(
                "藏身处设施 = {} 项（设置页下拉框）",
                facilities.as_array().map(|a| a.len()).unwrap_or(0)
            );
            let ids: Vec<String> = usage.keys().cloned().collect();
            let (with_buy, with_barter, example) = keys::acquire_stats(&data_root, &ids);
            println!(
                "获取方式  = {with_buy} 把有商人出售价 / {with_barter} 把有交换配方（样例 {:?}）",
                example
            );
            if let Some(ex) = example {
                let info = keys::key_info(&data_root, m.raw_maps(), &ex, "pve", &Value::Null);
                println!(
                    "样例价格  = {}（商人价 {} 条 / 跳蚤 {:?} / 交换 {} 条）",
                    info.get("name").and_then(|v| v.as_str()).unwrap_or("?"),
                    info.pointer("/acquire/traders").and_then(|g| g.as_array()).map(|a| a.len()).unwrap_or(0),
                    info.pointer("/acquire/flea").and_then(|v| v.as_f64()),
                    info.pointer("/acquire/barters").and_then(|g| g.as_array()).map(|a| a.len()).unwrap_or(0),
                );
            }
            // 任务/藏身处需求：拿一把有需求的钥匙验证（id 排序，保证每次输出一致）
            let mut sorted_ids: Vec<&String> = usage.keys().collect();
            sorted_ids.sort();
            let mut shown = false;
            for key_id in sorted_ids {
                let tasks = keys::task_needs(&data_root, &Value::Null, "pve", key_id);
                let hideout = keys::hideout_needs(&data_root, &Value::Null, "pve", key_id);
                if tasks.len() + hideout.len() > 0 {
                    println!(
                        "需求样例  = {key_id} 任务需求 {} 条 / 藏身处需求 {} 条",
                        tasks.len(),
                        hideout.len()
                    );
                    shown = true;
                    break;
                }
            }
            if !shown {
                println!("需求样例  = 没有任务/藏身处需求记录");
            }
        }
        Err(e) => {
            println!("地图加载失败：{e}");
            return 1;
        }
    }

    let sample = "2026-09-07[23-05]_58.02, 1.75, 49.47_0.01518, 0.90924, -0.03197, 0.41476_15.47 (0).png";
    println!(
        "截图解析  = {}",
        parse::parse_screenshot_filename(sample).map(|v| v.to_string()).unwrap_or_default()
    );
    for line in [
        "2026-09-07 23:18:12.829|1.0.5.0.45581|Info|application|scene preset path:maps/customs_preset.bundle rcid:bigmap.scenespreset.asset",
        "2026-09-07 23:18:12.829|x|Info|application|Session mode: Pve",
        "2026-09-07 23:18:12.829|x|Info|application|GameSpawned: 10.3",
    ] {
        println!("日志解析  = {}", parse::parse_log_line(line).map(|v| v.to_string()).unwrap_or_default());
    }

    let cfg = settings::load(&app_data.join("settings.json"));
    println!("settings  = logsPath={:?}", settings::s(&cfg, "logsPath"));
    let logs = settings::s(&cfg, "logsPath").to_string();
    if paths::is_dir(&logs) {
        let re = regex::Regex::new(r"^log_\d{4}\.\d{1,2}\.\d{1,2}_\d{1,2}-\d{1,2}-\d{1,2}_").unwrap();
        let n = std::fs::read_dir(&logs)
            .map(|rd| {
                rd.filter_map(|e| e.ok())
                    .filter(|e| re.is_match(&e.file_name().to_string_lossy()))
                    .count()
            })
            .unwrap_or(0);
        println!("日志会话  = {n} 个（{logs}）");
        // 任务日志识别：扫最近 3 个会话（和运行时同一套逻辑）
        let p = questlog::progress(std::path::Path::new(&logs), &cfg);
        println!(
            "任务日志  = {} 个会话 / {} 条任务事件（regular {} / pve {} / pvps {}）",
            questlog::MAX_SESSIONS.min(n),
            p.get("count").and_then(|v| v.as_i64()).unwrap_or(0),
            p.pointer("/modes/regular/count").and_then(|v| v.as_i64()).unwrap_or(0),
            p.pointer("/modes/pve/count").and_then(|v| v.as_i64()).unwrap_or(0),
            p.pointer("/modes/pvps/count").and_then(|v| v.as_i64()).unwrap_or(0),
        );
    }
    // 截图任务识别：任务库（含补录）+ 匹配规则（不跑 OCR，OCR 用 --quest-shot-test）
    {
        let tasks = crate::questshot::quest_tasks(&data_root);
        let idx = crate::questmatch::build_index(&tasks);
        let first_name = tasks
            .first()
            .and_then(|t| t.get("name"))
            .and_then(|v| v.as_str())
            .unwrap_or("新手上路")
            .to_string();
        let lines = vec![json!(first_name), json!("完全无关的一行字")];
        let r = crate::questmatch::match_quest_lines(&lines, &idx);
        let names: Vec<String> = r
            .get("matched")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .map(|m| m.get("name").and_then(|v| v.as_str()).unwrap_or("?").to_string())
                    .collect()
            })
            .unwrap_or_default();
        println!(
            "任务匹配  = 任务库 {} 条 / 命中 {}（{}）/ 存疑 {} / 未匹配 {}",
            tasks.len(),
            names.len(),
            names.join("、"),
            r.get("ambiguous").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
            r.get("unmatched").and_then(|v| v.as_i64()).unwrap_or(0),
        );
    }
    // 三狗追踪：解析 + 一小时窗口判定（不联网，联网用 cargo test -- --ignored）
    {
        let html = r#"<div class="goon-report-row"><strong>海关</strong><span>本地</span><span>甲</span><time>11 分钟前</time></div>
<div class="goon-report-row"><strong>森林</strong><span>本地</span><span>乙</span><time>2 小时前</time></div>"#;
        let rows = crate::goon::parse_reports(html, "本地");
        let hit = crate::goon::pick_alert(&rows, Some("customs"));
        let miss = crate::goon::pick_alert(&rows, Some("woods"));
        println!(
            "三狗解析  = {} 条上报 / 海关命中 {:?}（本地 {} 线上 {}）/ 森林 2 小时前命中 {:?}",
            rows.len(),
            hit.get("hit").and_then(|v| v.as_bool()).unwrap_or(false),
            hit.get("localCount").and_then(|v| v.as_i64()).unwrap_or(0),
            hit.get("onlineCount").and_then(|v| v.as_i64()).unwrap_or(0),
            miss.get("hit").and_then(|v| v.as_bool()).unwrap_or(false),
        );
    }
    println!("{}", update::probe());
    0
}
