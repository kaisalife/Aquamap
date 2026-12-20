//! 两个轮询监听器（对应 Electron 版的 log-watcher.js / screenshot-watcher.js）：
//!   - 游戏日志：找最新的 log_ 会话目录，增量读 application_*.log，识别进图 -> 切图
//!   - 截图目录：新出现的带坐标 PNG -> 更新定位 / 轨迹
//!
//! 都用轮询而不是文件系统通知：Windows 上 ReadDirectoryChangesW 在游戏一直写日志时
//! 事件会丢、延迟也不稳，700ms 轮询的代价（一次 readdir）完全可以接受。

use crate::parse;
use crate::paths;
use crate::state::AppState;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

const LOG_POLL_MS: u64 = 700;
const BACKFILL_BYTES: u64 = 2 * 1024 * 1024;
const SYNC_SCAN_BYTES: u64 = 8 * 1024 * 1024;
const SHOT_POLL_MS: u64 = 800;
const MAX_SEEN: usize = 2000;

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn setting_str(app: &AppHandle, key: &str) -> String {
    let st = app.state::<AppState>();
    let cfg = st.settings.lock().unwrap();
    crate::settings::s(&cfg, key).to_string()
}

fn setting_bool(app: &AppHandle, key: &str) -> bool {
    let st = app.state::<AppState>();
    let cfg = st.settings.lock().unwrap();
    crate::settings::b(&cfg, key, false)
}

pub fn spawn(app: AppHandle) {
    let a1 = app.clone();
    std::thread::spawn(move || log_loop(a1));
    let a2 = app.clone();
    std::thread::spawn(move || shot_loop(a2));
}

// ---------------------------------------------------------------------------
// 游戏日志
// ---------------------------------------------------------------------------

struct Tail {
    path: PathBuf,
    pos: u64,
    buf: String,
    /// 这一次读的是"启动时回补的历史日志"：只用来还原 state，不触发开窗/响铃/三狗提醒
    /// （原版靠"事件时间戳与当前时间差"过滤，移植版直接按"是不是回补"判断，更不容易误判）
    replay: bool,
}

pub struct Session {
    pub dir: PathBuf,
    pub name: String,
    pub version: String,
    pub ts: u128,
}

fn session_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^log_(\d{4}\.\d{1,2}\.\d{1,2}_\d{1,2}-\d{1,2}-\d{1,2})_(.+)$").unwrap()
    })
}

/// 是不是"主日志"。**名字不是以 `application_` 开头**：
/// 游戏真实文件名是 `<会话名> application_000.log`（会话名里带空格），例如
/// `2026.12.20_12-47-32_1.3.5.1.49322 application_000.log`。
/// 原版 `log-watcher.js` 的匹配是 `/ application_\d+\.log$/i`（前面有个空格），
/// 2026-12-20 这里是按"开头"判的 —— 结果一个日志都读不到：自动截图永远 not-in-raid、
/// 自动切图/提示音/模式判定/任务日志同步全部静默失效。两种写法都要认。
pub(crate) fn is_application_log(name: &str) -> bool {
    let lower = name.to_lowercase();
    let Some(i) = lower.rfind("application_") else {
        return false;
    };
    let rest = &lower[i + "application_".len()..];
    match rest.strip_suffix(".log") {
        Some(stem) => !stem.is_empty() && stem.chars().all(|c| c.is_ascii_digit()),
        None => false,
    }
}

fn application_logs(dir: &Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = std::fs::read_dir(dir)
        .map(|rd| {
            rd.filter_map(|e| e.ok())
                .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
                .filter(|e| is_application_log(&e.file_name().to_string_lossy()))
                .map(|e| e.path())
                .collect()
        })
        .unwrap_or_default();
    out.sort();
    out
}

/// 会话目录名里的时间（本地时间"当 UTC"统一刻度），解析不出来退回最新日志文件的 mtime
fn session_time(name: &str, dir: &Path) -> Option<(u128, String)> {
    if let Some(c) = session_re().captures(name) {
        let stamp = &c[1];
        let parts: Vec<u32> = stamp
            .split(|ch| ch == '.' || ch == '_' || ch == '-')
            .filter_map(|s| s.parse().ok())
            .collect();
        if parts.len() == 6 {
            // 用 civil 日期换算成"毫秒"只为了排序，不需要真实时区：
            // 统一按 UTC 处理即可（同名刻度下相对顺序是对的）。
            let days = days_from_civil(parts[0] as i64, parts[1] as i64, parts[2] as i64);
            let ms = days as u128 * 86_400_000
                + parts[3] as u128 * 3_600_000
                + parts[4] as u128 * 60_000
                + parts[5] as u128 * 1_000;
            return Some((ms, c[2].to_string()));
        }
    }
    // 兜底：里面有 application_*.log 就当会话，用最新 mtime 排序
    let mut newest: u128 = 0;
    for f in application_logs(dir) {
        if let Ok(md) = std::fs::metadata(&f) {
            if let Ok(t) = md.modified() {
                if let Ok(d) = t.duration_since(UNIX_EPOCH) {
                    newest = newest.max(d.as_millis());
                }
            }
        }
    }
    if newest == 0 {
        None
    } else {
        Some((newest, String::new()))
    }
}

/// Howard Hinnant 的 days_from_civil
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

pub fn list_sessions(root: &Path) -> Vec<Session> {
    let Ok(rd) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut out: Vec<Session> = Vec::new();
    for e in rd.filter_map(|x| x.ok()) {
        let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
        if !is_dir {
            continue;
        }
        let name = e.file_name().to_string_lossy().to_string();
        let dir = e.path();
        if let Some((ts, version)) = session_time(&name, &dir) {
            out.push(Session {
                dir,
                name,
                version,
                ts,
            });
        }
    }
    out.sort_by(|a, b| b.ts.cmp(&a.ts).then_with(|| b.name.cmp(&a.name)));
    out
}

fn log_loop(app: AppHandle) {
    let mut tails: Vec<Tail> = Vec::new();
    let mut current: Option<PathBuf> = None;
    let mut session_name = String::new();
    let mut session_version = String::new();
    let mut last_root = String::from("\u{0}");
    let mut no_session_reported = false;

    loop {
        std::thread::sleep(Duration::from_millis(LOG_POLL_MS));
        let root = setting_str(&app, "logsPath");
        if root != last_root {
            last_root = root.clone();
            current = None;
            tails.clear();
            no_session_reported = false;
        }
        if root.is_empty() || !paths::is_dir(&root) {
            if !no_session_reported {
                no_session_reported = true;
                crate::state::update(
                    &app,
                    json!({ "logSummary": { "session": null, "version": null,
                        "lastEvent": null, "state": "no-root", "root": root } }),
                );
                eprintln!("[logs] 日志目录未设置或不存在：{root}");
            }
            continue;
        }
        let sessions = list_sessions(Path::new(&root));
        let Some(latest) = sessions.first() else {
            if !no_session_reported {
                no_session_reported = true;
                crate::state::update(
                    &app,
                    json!({ "logSummary": { "session": null, "version": null,
                        "lastEvent": null, "state": "no-session", "root": root } }),
                );
                eprintln!("[logs] 目录里没有 log_ 会话：{root}");
            }
            continue;
        };
        no_session_reported = false;

        if current.as_deref() != Some(latest.dir.as_path()) {
            current = Some(latest.dir.clone());
            session_name = latest.name.clone();
            session_version = latest.version.clone();
            tails.clear();
            for f in application_logs(&latest.dir) {
                let size = std::fs::metadata(&f).map(|m| m.len()).unwrap_or(0);
                let pos = size.saturating_sub(BACKFILL_BYTES);
                tails.push(Tail {
                    path: f,
                    pos,
                    buf: String::new(),
                    replay: pos < size,
                });
            }
            let n_files = tails.len();
            eprintln!("[logs] 当前会话：{} ({})", latest.name, latest.version);
            // 写进 app.log（不只是 stderr）：用户看不到控制台，"日志有没有被读进来"
            // 是自动截图/自动切图不工作时第一个要确认的事
            crate::commands::app_log(
                &app,
                &format!(
                    "[logs] 当前会话：{} ({}) · 主日志 {n_files} 个",
                    latest.name, latest.version
                ),
            );
            if n_files == 0 {
                crate::commands::app_log(
                    &app,
                    "[logs] 会话里还没有 application_*.log（游戏刚启动时会晚几百毫秒出现）",
                );
            }
            sync_last_map(&app, &latest);
            crate::events::reset_session(&app);
            // 新会话的 Session mode 还没到之前，别沿用上一局判出来的模式
            crate::mode::reset_for_session(&app);
        }

        // 会话目录先建、application_*.log 晚几百毫秒才出现，所以每轮都补开
        for f in application_logs(current.as_deref().unwrap_or(Path::new(""))) {
            if tails.iter().any(|t| t.path == f) {
                continue;
            }
            let size = std::fs::metadata(&f).map(|m| m.len()).unwrap_or(0);
            tails.push(Tail {
                path: f,
                pos: size,
                buf: String::new(),
                replay: false,
            });
            // 补开的文件里可能已经有进图行：回扫一次
            let sess = Session {
                dir: current.clone().unwrap_or_default(),
                name: session_name.clone(),
                version: session_version.clone(),
                ts: 0,
            };
            sync_last_map(&app, &sess);
        }

        for t in tails.iter_mut() {
            read_tail(&app, t, &session_name, &session_version);
        }
    }
}

fn read_tail(app: &AppHandle, t: &mut Tail, session: &str, version: &str) {
    let Ok(mut f) = File::open(&t.path) else { return };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    if len < t.pos {
        // 文件被截断/轮转
        t.pos = 0;
        t.buf.clear();
    }
    if len <= t.pos {
        return;
    }
    if f.seek(SeekFrom::Start(t.pos)).is_err() {
        return;
    }
    // 回补那一批一次读完（最多 2 MB）：分批读会让"哪些行算历史"变得含糊，
    // 而历史行不能触发开窗/响铃（见 events.rs 的注释）。
    let want = if t.replay {
        (len - t.pos) as usize
    } else {
        (len - t.pos).min(512 * 1024) as usize
    };
    let mut buf = vec![0u8; want];
    let Ok(n) = f.read(&mut buf) else { return };
    if n == 0 {
        return;
    }
    t.pos += n as u64;
    let live = !t.replay;
    t.replay = false;
    let text = format!("{}{}", t.buf, String::from_utf8_lossy(&buf[..n]));
    let mut lines: Vec<&str> = text.split('\n').collect();
    t.buf = lines.pop().unwrap_or("").to_string();
    for line in lines {
        if line.trim().is_empty() {
            continue;
        }
        if let Some(ev) = parse::parse_log_line(line) {
            handle_event(app, &ev, session, version, live);
        }
    }
}

/// 回扫会话日志，找"最后一处能确定地图的日志行"（应用在局内启动时靠它立刻切图）
fn sync_last_map(app: &AppHandle, sess: &Session) {
    let mut best: Option<Value> = None;
    for f in application_logs(&sess.dir) {
        let Ok(mut file) = File::open(&f) else { continue };
        let size = file.metadata().map(|m| m.len()).unwrap_or(0);
        let from = size.saturating_sub(SYNC_SCAN_BYTES);
        if file.seek(SeekFrom::Start(from)).is_err() {
            continue;
        }
        let mut buf = String::new();
        if file.read_to_string(&mut buf).is_err() {
            continue;
        }
        let lines: Vec<&str> = buf.split('\n').collect();
        for line in lines.iter().rev() {
            let Some(ev) = parse::parse_log_line(line) else {
                continue;
            };
            let typ = ev.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if typ != "scene-preset" && typ != "network-game-create" {
                continue;
            }
            if ev.get("raidCode").map(|v| !v.is_null()).unwrap_or(false) {
                best = Some(ev);
            }
            break; // 每个文件只看最后一条地图行
        }
    }
    if let Some(ev) = best {
        handle_event(app, &ev, &sess.name, &sess.version, false);
    }
}

fn handle_event(app: &AppHandle, ev: &Value, session: &str, version: &str, live: bool) {
    let st = app.state::<AppState>();
    let mut patch: Map<String, Value> = Map::new();
    let typ = ev.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let mut detail_key = String::new();
    let mut detail_name = String::new();

    if typ == "scene-preset" || typ == "network-game-create" {
        if let Some(code) = ev.get("raidCode").and_then(|v| v.as_str()) {
            let guard = st.maps.read().unwrap();
            if let Some(d) = guard.as_ref().and_then(|m| m.by_raid_code(code)) {
                let id = d.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let key = d.get("key").and_then(|v| v.as_str()).unwrap_or("").to_string();
                detail_key = key.clone();
                detail_name = d.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let cur = st
                    .state
                    .lock()
                    .unwrap()
                    .get("mapId")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                if !id.is_empty() && cur.as_deref() != Some(id.as_str()) {
                    eprintln!("[logs] 切换地图 -> {key} ({id}) by {typ} raidCode={code}");
                    patch.insert("mapId".into(), json!(id));
                    patch.insert("mapKey".into(), json!(key));
                    patch.insert("floor".into(), json!("auto"));
                    patch.insert("lastMapSource".into(), json!("logs"));
                }
            } else {
                eprintln!("[logs] 认不出的 raidCode：{code}（在 parse.rs 的映射表里补一行）");
            }
        }
    }

    patch.insert(
        "logSummary".into(),
        json!({ "session": session, "version": version, "lastEvent": ev }),
    );
    crate::state::update(app, Value::Object(patch));

    // 游戏模式：`Session mode:` 是判定的主证据（回补的历史行也要收，否则开着程序进游戏判不出来）
    if typ == "session-mode" {
        if let Some(m) = ev.get("mode").and_then(|v| v.as_str()) {
            crate::mode::note_session_mode(app, m);
        }
    }

    // 战局流程（自动开小地图 / 提示音 / 三狗提醒 / 新一局清轨迹）：见 events.rs
    crate::events::on_log(app, ev, live, &detail_key, &detail_name);
}

// ---------------------------------------------------------------------------
// 截图目录
// ---------------------------------------------------------------------------

fn shot_loop(app: AppHandle) {
    let mut seen: HashMap<String, (u64, u64)> = HashMap::new();
    let mut last_dir = String::from("\u{0}");
    let mut initial = true;

    loop {
        std::thread::sleep(Duration::from_millis(SHOT_POLL_MS));
        let dir = setting_str(&app, "screenshotsPath");
        if dir != last_dir {
            last_dir = dir.clone();
            seen.clear();
            initial = true;
        }
        if dir.is_empty() || !paths::is_dir(&dir) {
            continue;
        }
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        let mut names: Vec<String> = Vec::new();
        for e in rd.filter_map(|x| x.ok()) {
            let name = e.file_name().to_string_lossy().to_string();
            if name.to_lowercase().ends_with(".png") {
                names.push(name);
            }
        }
        names.sort();
        for name in names {
            if !initial && seen.contains_key(&name) {
                continue;
            }
            let full = Path::new(&dir).join(&name);
            let Ok(md) = std::fs::metadata(&full) else { continue };
            let sig = (
                md.len(),
                md.modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0),
            );
            if seen.get(&name) == Some(&sig) {
                continue;
            }
            seen.insert(name.clone(), sig);
            if initial {
                continue;
            }
            // 「截图添加任务」：任务界面截的图不一定带坐标，所以任意新 PNG 都要先收一份
            // （设置里开了"自动删除截图"时 apply_position 会把原图删掉，顺序不能反）
            crate::questshot::take_file(&app, &name);
            // 目录里出现了新 PNG = 刚才那次自动按键大概率有效，清掉"连续没效果"计数
            crate::autoshot::note_screenshot(&app, &name);
            let Some(pos) = parse::parse_screenshot_filename(&name) else {
                continue;
            };
            apply_position(&app, &pos, &name, &full);
        }
        if seen.len() > MAX_SEEN {
            // 基线太多：只保留文件名前缀最大的一批（按名字时间戳排序，等价于最新）
            let mut keys: Vec<String> = seen.keys().cloned().collect();
            keys.sort();
            let drop_n = keys.len() - MAX_SEEN;
            for k in keys.into_iter().take(drop_n) {
                seen.remove(&k);
            }
        }
        initial = false;
    }
}

/// 把一张截图的坐标写进 state（手动导入也走这里）
pub fn apply_position(app: &AppHandle, pos: &Value, file: &str, path: &Path) {
    let st = app.state::<AppState>();
    let q: Vec<f64> = pos
        .get("quaternion")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_f64()).collect())
        .unwrap_or_default();
    let heading = parse::quaternion_yaw_deg(&q);

    let at = now_ms();
    let x = pos.get("x").cloned().unwrap_or(Value::Null);
    let y = pos.get("y").cloned().unwrap_or(Value::Null);
    let z = pos.get("z").cloned().unwrap_or(Value::Null);

    let trail = {
        let mut trail = st
            .state
            .lock()
            .unwrap()
            .get("trail")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        trail.push(json!({ "x": x, "z": z, "at": at, "file": file }));
        if trail.len() > 200 {
            let drop_n = trail.len() - 200;
            trail.drain(0..drop_n);
        }
        Value::Array(trail)
    };

    let patch = json!({
        "position": { "x": x, "y": y, "z": z },
        "quaternion": pos.get("quaternion").cloned().unwrap_or(Value::Null),
        "headingDeg": heading,
        "positionAt": at,
        "trail": trail,
        "lastFile": file,
    });
    crate::state::update(app, patch);
    // 拿到新定位：自动截图的按键确实生效了（见 autoshot::note_position）
    crate::autoshot::note_position(app);

    if setting_bool(app, "autoDeleteScreenshots") {
        let _ = std::fs::remove_file(path);
    }
}

/// 最近一张能解析出坐标的截图（「导入截图」按钮）
pub fn latest_screenshot(app: &AppHandle) -> Option<(Value, String, PathBuf)> {
    let dir = setting_str(app, "screenshotsPath");
    if dir.is_empty() {
        return None;
    }
    let mut names: Vec<String> = std::fs::read_dir(&dir)
        .ok()?
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.to_lowercase().ends_with(".png"))
        .collect();
    names.sort();
    for name in names.iter().rev() {
        if let Some(pos) = parse::parse_screenshot_filename(name) {
            return Some((pos, name.clone(), Path::new(&dir).join(name)));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::is_application_log;

    #[test]
    fn application_log_matches_prefixed_names() {
        // 游戏真实命名：<会话名> application_000.log（2026-12-20 就栽在这）
        assert!(is_application_log(
            "2026.12.20_12-47-32_1.3.5.1.49322 application_000.log"
        ));
        assert!(is_application_log("application_000.log"));
        assert!(is_application_log(
            "2026.12.20_10-49-15_1.3.5.1.49322 application_12.log"
        ));
        assert!(is_application_log(
            "2026.12.20_10-49-15_1.3.5.1.49322 APPLICATION_1.LOG"
        ));
    }

    #[test]
    fn application_log_rejects_other_logs() {
        assert!(!is_application_log(
            "2026.12.20_12-47-32_1.3.5.1.49322 aiData_000.log"
        ));
        assert!(!is_application_log(
            "2026.12.20_12-47-32_1.3.5.1.49322 backend_000.log"
        ));
        assert!(!is_application_log("application_.log"));
        assert!(!is_application_log("application_000.log.bak"));
    }
}
