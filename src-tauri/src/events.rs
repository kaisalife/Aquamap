//! 日志事件驱动的后台行为：对应 Electron 版的
//! `src/auto-show.js`（自动开小地图）、`src/raid-alerts.js`（战局提示音）、
//! `main.js` 里的 `maybeGoonAlert`（三狗提醒）以及"新一局清轨迹/清截图目录"。
//!
//! 这些行为共同的前提是"**事件是实时的**"：应用启动时会回补 2 MB 历史日志，
//! 那些历史事件不能触发开窗、响铃、弹三狗提醒（原版靠 `ev.ts` 与当前时间差过滤，
//! 移植版直接把"回补读出来的行"标记成 replay —— 见 `watch.rs` 的 `Tail.replay`）。
//!
//! 状态全部放在本模块的 `Rt` 里（不写进 state）：这些是"过程"不是"界面状态"，
//! 唯一对外可见的是 `state.raidAlert` / `state.goonAlert` 两个一次性事件。

use crate::goon;
use crate::settings;
use crate::state::{self, AppState};
use crate::watch;
use serde_json::{json, Value};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Manager};

/// GameSpawned -> GameStarting 的实测长度（原版 raid-alerts.js 的 COUNTDOWN_SEC）
const COUNTDOWN_SEC: i64 = 10;
/// 三狗上报缓存 5 分钟（原版 GOON_TTL）
const GOON_TTL_MS: i64 = 5 * 60 * 1000;

struct Rt {
    /// 自动开小地图：0=idle 1=matching 2=in-raid
    auto_phase: u8,
    /// 转移途中的 profile-selected 不算局末（用户 2026-11-27：转移时小地图自己关了）
    in_transit: bool,
    /// 提示音状态：0=idle 1=matching 2=found 3=countdown 4=entering 5=in-raid
    alert_phase: u8,
    /// 还没响的倒计时提示：(到点毫秒, 还剩几秒)
    scheduled: Vec<(i64, i64)>,
    goon_alerted: bool,
    goon_last_map: Option<String>,
    goon_busy: bool,
    goon_at: i64,
    goon_reports: Vec<Value>,
}

fn rt() -> MutexGuard<'static, Rt> {
    static RT: OnceLock<Mutex<Rt>> = OnceLock::new();
    RT.get_or_init(|| {
        Mutex::new(Rt {
            auto_phase: 0,
            in_transit: false,
            alert_phase: 0,
            scheduled: Vec::new(),
            goon_alerted: false,
            goon_last_map: None,
            goon_busy: false,
            goon_at: 0,
            goon_reports: Vec::new(),
        })
    })
    .lock()
    .unwrap()
}

fn log(app: &AppHandle, msg: &str) {
    crate::commands::app_log(app, msg);
}

fn setting_bool(app: &AppHandle, key: &str, dflt: bool) -> bool {
    let st = app.state::<AppState>();
    let cfg = st.settings.lock().unwrap();
    settings::b(&cfg, key, dflt)
}

fn setting_i64(app: &AppHandle, key: &str, dflt: i64) -> i64 {
    let st = app.state::<AppState>();
    let cfg = st.settings.lock().unwrap();
    cfg.get(key).and_then(|v| v.as_i64()).unwrap_or(dflt)
}

/// 配置变了（autoShowMap / alertLeadSec / goonAlert）：把进行中的状态复位，
/// 让新配置从下一条日志开始按新规则走（和 Electron 的 setEnabled/reset 一致）
pub fn apply(app: &AppHandle) {
    {
        let mut g = rt();
        g.auto_phase = 0;
        g.in_transit = false;
        g.scheduled.clear();
    }
    log(
        app,
        &format!(
            "[autoshow] 自动开小地图：{}",
            if setting_bool(app, "autoShowMap", true) {
                "开"
            } else {
                "关"
            }
        ),
    );
}

/// 换日志会话（新一次游戏启动）：所有"这一局"的状态都作废
pub fn reset_session(app: &AppHandle) {
    let mut g = rt();
    g.auto_phase = 0;
    g.in_transit = false;
    g.alert_phase = 0;
    g.scheduled.clear();
    g.goon_alerted = false;
    drop(g);
    log(app, "[raid] 换日志会话：战局状态已复位");
}

/// 一条日志事件（`live=false` 表示这是启动回补读出来的历史行）
pub fn on_log(app: &AppHandle, ev: &Value, live: bool, map_key: &str, map_name: &str) {
    let typ = ev.get("type").and_then(|v| v.as_str()).unwrap_or("");
    if typ.is_empty() {
        return;
    }
    if typ == "session-mode" {
        crate::mode::refresh(app);
    }
    if !live {
        return;
    }
    match typ {
        "matching-start" | "matching-completed" => {
            // 上一局彻底结束了：轨迹/位置/截图目录都清掉（用户 2026-11-21、2026-11-27 的要求）
            clear_raid_state(
                app,
                if typ == "matching-start" {
                    "开始匹配"
                } else {
                    "匹配成功"
                },
            );
            {
                let mut g = rt();
                g.goon_alerted = false;
            }
            auto_show(app, typ);
            feed_alerts(app, typ);
        }
        "scene-preset" | "network-game-create" => {
            // 进图行 = 新一局：上一局的箭头/轨迹不再适用
            clear_new_raid(app, typ);
            auto_show(app, typ);
            feed_alerts(app, typ);
            if !map_key.is_empty() {
                maybe_goon_alert(app, map_key, map_name);
            }
        }
        "transit" => {
            auto_show(app, typ);
            feed_alerts(app, typ);
        }
        "game-spawned" | "game-starting" | "game-started" => {
            auto_show(app, typ);
            feed_alerts(app, typ);
        }
        "profile-selected" => {
            auto_show(app, typ);
            feed_alerts(app, typ);
            let mut g = rt();
            g.goon_alerted = false;
        }
        _ => {}
    }
}

// ---------------------------------------------------------------------------
// 新一局：清轨迹 / 清截图目录
// ---------------------------------------------------------------------------

fn clear_raid_state(app: &AppHandle, why: &str) {
    let had = {
        let st = app.state::<AppState>();
        let s = st.state.lock().unwrap();
        let has_pos = s.get("position").map(|v| !v.is_null()).unwrap_or(false);
        let trail_len = s
            .get("trail")
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0);
        if has_pos || trail_len > 0 {
            Some(trail_len)
        } else {
            None
        }
    };
    if let Some(n) = had {
        log(app, &format!("[raid] {why}：清空上一局的轨迹 {n} 点 + 玩家位置"));
        state::update(
            app,
            json!({ "trail": [], "position": Value::Null, "quaternion": Value::Null,
                    "headingDeg": Value::Null, "positionAt": Value::Null, "lastFile": Value::Null }),
        );
        let dropped = crate::room::new_raid(app, watch::now_ms());
        if dropped > 0 {
            log(app, &format!("[raid] {why}：清掉 {dropped} 个队友的残留位置"));
        }
    }
    clear_screenshots(app, why);
}

fn clear_new_raid(app: &AppHandle, typ: &str) {
    let had = {
        let st = app.state::<AppState>();
        let s = st.state.lock().unwrap();
        let has_pos = s.get("position").map(|v| !v.is_null()).unwrap_or(false);
        let trail_len = s
            .get("trail")
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0);
        (has_pos, trail_len)
    };
    if had.0 || had.1 > 0 {
        log(
            app,
            &format!("[raid] 新一局（{typ}）：清空轨迹 {} 点 + 玩家位置", had.1),
        );
        state::update(
            app,
            json!({ "trail": [], "position": Value::Null, "quaternion": Value::Null,
                    "headingDeg": Value::Null, "positionAt": Value::Null,
                    "lastFile": Value::Null, "floor": "auto" }),
        );
        let dropped = crate::room::new_raid(app, watch::now_ms());
        if dropped > 0 {
            log(app, &format!("[raid] 新一局：清掉 {dropped} 个队友的残留位置"));
        }
    }
}

/// 清空截图目录（原版每次开始匹配/匹配成功都清一次，免得越积越多）。
///
/// 只删 `.png`：原版删目录下所有文件 —— 移植版把"截图目录"做成了可自由选择的路径，
/// 万一指到桌面/Documents，按原版逻辑会把无关文件一起删掉，代价太大。
/// 游戏截图只可能是 PNG，所以这个收窄不影响功能。
fn clear_screenshots(app: &AppHandle, why: &str) {
    let dir = {
        let st = app.state::<AppState>();
        let cfg = st.settings.lock().unwrap();
        settings::s(&cfg, "screenshotsPath").to_string()
    };
    if dir.trim().is_empty() {
        return;
    }
    let Ok(rd) = std::fs::read_dir(&dir) else {
        log(app, &format!("[shots] {why}：清空截图目录失败（目录读不到）· {dir}"));
        return;
    };
    let mut n = 0;
    let mut failed = 0;
    for e in rd.filter_map(|x| x.ok()) {
        let name = e.file_name().to_string_lossy().to_lowercase();
        if !name.ends_with(".png") {
            continue;
        }
        match std::fs::remove_file(e.path()) {
            Ok(_) => n += 1,
            Err(_) => failed += 1,
        }
    }
    log(
        app,
        &format!(
            "[shots] {why}：清空截图目录 {n} 个文件{} · {dir}",
            if failed > 0 {
                format!("（{failed} 个删不掉）")
            } else {
                String::new()
            }
        ),
    );
}

// ---------------------------------------------------------------------------
// 自动开小地图
// ---------------------------------------------------------------------------

fn auto_show(app: &AppHandle, typ: &str) {
    if !setting_bool(app, "autoShowMap", true) {
        return;
    }
    let mut act: Option<&'static str> = None;
    {
        let mut g = rt();
        match typ {
            "matching-start" | "matching-completed" => {
                if g.auto_phase == 0 {
                    g.auto_phase = 1;
                    act = Some("show");
                }
            }
            "transit" => {
                // 转移不是局末：保持地图开着（用户 2026-11-27 报过"转移时小地图自己关了"）
                g.in_transit = true;
                g.auto_phase = 1;
                act = Some("show");
            }
            "game-started" => g.auto_phase = 2,
            "profile-selected" => {
                if g.in_transit {
                    g.in_transit = false;
                    g.auto_phase = 1;
                } else if g.auto_phase != 0 {
                    g.auto_phase = 0;
                    act = Some("minimize");
                }
            }
            _ => {}
        }
    }
    match act {
        Some("show") => {
            log(app, "[autoshow] 开始匹配：打开小地图");
            set_mini_visible(app, true);
        }
        Some("minimize") => {
            log(app, "[autoshow] 本局结束：收起小地图");
            set_mini_visible(app, false);
        }
        _ => {}
    }
}

/// 写 `miniVisible` 并建/收窗口。和 `windows::toggle_mini` 的区别：
/// 这里不"切换"，只确保最终状态；且小地图总开关（miniRadar）关着时一概不动。
fn set_mini_visible(app: &AppHandle, visible: bool) {
    let radar_on = {
        let st = app.state::<AppState>();
        let cfg = st.settings.lock().unwrap();
        settings::b(&cfg, "miniRadar", true)
    };
    if !radar_on {
        log(app, "[autoshow] 小地图总开关关着，不动雷达");
        return;
    }
    {
        let st = app.state::<AppState>();
        let mut cfg = st.settings.lock().unwrap();
        cfg["miniVisible"] = json!(visible);
        let snap = cfg.clone();
        drop(cfg);
        settings::save_async(st.settings_path.clone(), snap);
    }
    if visible {
        crate::windows::ensure_mini(app);
    } else if let Some(w) = app.get_webview_window("mini") {
        let _ = w.hide();
    }
    state::broadcast(app);
}

// ---------------------------------------------------------------------------
// 战局提示音（声音在渲染层放，这里只发事件）
// ---------------------------------------------------------------------------

fn feed_alerts(app: &AppHandle, typ: &str) {
    let now = watch::now_ms();
    let lead = setting_i64(app, "alertLeadSec", 3).clamp(1, 10);
    let mut emit: Option<(&'static str, i64)> = None;
    {
        let mut g = rt();
        match typ {
            "matching-start" => {
                g.alert_phase = 1;
                g.scheduled.clear();
                emit = Some(("match-queue", 0));
            }
            "matching-completed" => {
                g.alert_phase = 2;
                g.scheduled.clear();
                emit = Some(("match-found", 0));
            }
            "game-spawned" => {
                g.alert_phase = 3;
                g.scheduled.clear();
                // 最后 leadSec 秒各响一声（用户可配 1~10，默认 3）
                for i in (1..=lead).rev() {
                    g.scheduled.push((now + (COUNTDOWN_SEC - i) * 1000, i));
                }
            }
            "game-starting" => {
                g.alert_phase = 4;
                // 倒计时提前结束：还没响的立刻补一声，别静悄悄进去
                let missed = g.scheduled.iter().any(|(at, _)| *at > now);
                g.scheduled.clear();
                if missed {
                    emit = Some(("countdown", 0));
                }
            }
            "game-started" | "scene-preset" | "network-game-create" => {
                g.alert_phase = 5;
                g.scheduled.clear();
            }
            _ => {}
        }
    }
    if let Some((kind, remain)) = emit {
        emit_alert(app, kind, remain);
    }
}

fn emit_alert(app: &AppHandle, kind: &str, remain: i64) {
    let at = watch::now_ms();
    log(
        app,
        &format!(
            "[alert] 响铃 {kind}{}",
            if remain > 0 {
                format!("（还剩 {remain} 秒）")
            } else {
                String::new()
            }
        ),
    );
    state::update(
        app,
        json!({ "raidAlert": { "kind": kind, "at": at, "remain": remain } }),
    );
    // 提示音是**事件**不是状态：广播完立刻摘掉，免得之后每条状态推送都把它带一遍
    // （否则新开窗口会补响一次，也看不出"到底响了几次"）。
    app.state::<AppState>()
        .patch(&json!({ "raidAlert": Value::Null }));
}

/// 常驻 200ms 线程：倒计时的几声落在两条日志之间，只能靠定时器
pub fn spawn(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(200));
        let now = watch::now_ms();
        let due: Vec<i64> = {
            let mut g = rt();
            let mut keep: Vec<(i64, i64)> = Vec::with_capacity(g.scheduled.len());
            let mut due: Vec<i64> = Vec::new();
            for (at, remain) in g.scheduled.drain(..) {
                if at <= now {
                    due.push(remain);
                } else {
                    keep.push((at, remain));
                }
            }
            g.scheduled = keep;
            due
        };
        for remain in due {
            emit_alert(&app, "countdown", remain);
        }
    });
}

// ---------------------------------------------------------------------------
// 三狗提醒
// ---------------------------------------------------------------------------

/// 三狗提醒（用户 2026-11-22）：只在 PVE、只在这四张图、一局只提醒一次，
/// 连续打同一张图不重复弹（原版 main.js 的 maybeGoonAlert）。
fn maybe_goon_alert(app: &AppHandle, map_key: &str, map_name: &str) {
    let cfg_ok = setting_bool(app, "goonAlert", true);
    if !cfg_ok {
        return;
    }
    let mode = {
        let st = app.state::<AppState>();
        let s = st.state.lock().unwrap();
        s.get("gameMode")
            .and_then(|v| v.as_str())
            .unwrap_or("pve")
            .to_string()
    };
    if mode != "pve" {
        return;
    }
    if !goon::GOON_MAP_KEYS.iter().any(|(k, _)| *k == map_key) {
        return;
    }
    let now = watch::now_ms();
    let cached: Option<Vec<Value>>;
    {
        let mut g = rt();
        if g.goon_busy || g.goon_alerted {
            return;
        }
        if g.goon_last_map.as_deref() == Some(map_key) {
            log(
                app,
                &format!("[goon] {map_name}：这张图刚提醒过，连续打同一张不再弹"),
            );
            return;
        }
        if g.goon_last_map.as_deref().map(|m| m != map_key).unwrap_or(false) {
            g.goon_last_map = None;
        }
        cached = if g.goon_at > 0 && now - g.goon_at < GOON_TTL_MS && !g.goon_reports.is_empty()
        {
            Some(g.goon_reports.clone())
        } else {
            None
        };
        g.goon_busy = true;
    }

    let app2 = app.clone();
    let map_key = map_key.to_string();
    let map_name = map_name.to_string();
    std::thread::spawn(move || {
        let reports = match cached {
            Some(r) => r,
            None => match goon::fetch_reports() {
                Ok(r) => {
                    let mut g = rt();
                    g.goon_at = watch::now_ms();
                    g.goon_reports = r.clone();
                    r
                }
                Err(e) => {
                    log(&app2, &format!("[goon] 拉取失败：{e}"));
                    rt().goon_busy = false;
                    return;
                }
            },
        };
        let a = goon::pick_alert(&reports, Some(&map_key));
        let hit = a.get("hit").and_then(|v| v.as_bool()).unwrap_or(false);
        if !hit {
            let recent = a
                .get("recent")
                .and_then(|v| v.as_array())
                .map(|x| x.len())
                .unwrap_or(0);
            log(
                &app2,
                &format!("[goon] {map_name}：最近 {recent} 次上报里没有这张图，不提醒"),
            );
            rt().goon_busy = false;
            return;
        }
        {
            let mut g = rt();
            g.goon_busy = false;
            g.goon_alerted = true;
            g.goon_last_map = Some(map_key.clone());
        }
        let count = a.get("count").and_then(|v| v.as_i64()).unwrap_or(0);
        let scopes = a
            .get("scopes")
            .and_then(|v| v.as_array())
            .map(|x| {
                x.iter()
                    .filter_map(|s| s.as_str())
                    .collect::<Vec<_>>()
                    .join("/")
            })
            .unwrap_or_default();
        log(
            &app2,
            &format!("[goon] {map_name}：最近上报里有 {count} 次是这张图（{scopes}），提醒"),
        );
        let mut payload = a;
        if let Some(o) = payload.as_object_mut() {
            o.insert("at".into(), json!(watch::now_ms()));
            o.insert("mapKey".into(), json!(map_key));
            o.insert("mapName".into(), json!(map_name));
        }
        state::update(&app2, json!({ "goonAlert": payload }));
        // 一次性事件：广播完摘掉，别让后续新开的窗口（大地图）再弹一遍
        app2.state::<AppState>()
            .patch(&json!({ "goonAlert": Value::Null }));
    });
}
