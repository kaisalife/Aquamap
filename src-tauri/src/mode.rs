//! 游戏模式判定的**接线层**（纯逻辑在 `game_mode.rs`）。
//!
//! Electron 版是"设置 + 日志"两路判定，并且日志侧要扫会话文件找 `Session mode:` 与主网关
//! （`src/game-mode.js` 的 detectGameModeFromLogs）。移植版的日志监听本来就把每条
//! `Session mode:` 解析成了 `session-mode` 事件（`parse.rs`），所以这里只做两件事：
//!   1. 记住最后一条 `Session mode:`（启动回补读到的也算，这样开着程序进游戏也能立刻判对）；
//!   2. 把 `settings.gameMode`（auto/regular/pve/pvps）与它合并成 state 的三个字段。
//!
//! 网关那一路没做：它是 `Session mode` 认不出时的**兜底**（原版注释：本机 181 个会话里
//! 只有 Pve/Regular 两种 token），正常日志永远有 token；真遇上"只写 Regular 的赛季角色"，
//! 用户在设置里手动锁 PVPS 即可 —— 手动锁定的优先级本来就最高。

use crate::game_mode;
use crate::state::{self, AppState};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Manager};

struct Rt {
    /// 归一化后的日志判定模式（None = 还没判/认不出）
    logs_mode: Option<&'static str>,
    /// 最后一条 `Session mode:` 的原文（写进 gameModeDetail 当证据）
    token: String,
    /// 本会话的主网关域名（`gw-pve.escapefromtarkov.com`）。`Session mode` 认不出时靠它兜底，
    /// 对齐原版 `detectGameModeFromLogs`：只取**出现次数最多**的那个网关。
    host: String,
    /// 上一次写进 app.log 的结论（只在变化时打日志，别一秒刷一条）
    last_logged: String,
}

fn rt() -> std::sync::MutexGuard<'static, Rt> {
    static RT: OnceLock<Mutex<Rt>> = OnceLock::new();
    RT.get_or_init(|| {
        Mutex::new(Rt {
            logs_mode: None,
            token: String::new(),
            host: String::new(),
            last_logged: String::new(),
        })
    })
    .lock()
    .unwrap()
}

/// 日志里出现 `Session mode: X`（回补的历史行也算）
pub fn note_session_mode(app: &AppHandle, token: &str) {
    if token.is_empty() {
        return;
    }
    // 挂上会话的那一刻网关行可能还没写进来：这里补扫一次（只在还没有网关时扫，避免频繁读盘）
    let need_scan = {
        let g = rt();
        g.host.is_empty()
    };
    let host = if need_scan { scan_gateway(app) } else { None };
    {
        let mut g = rt();
        g.token = token.to_string();
        if let Some(h) = host {
            g.host = h;
        }
        let d = game_mode::detect(Some(&g.token), Some(&g.host), None);
        g.logs_mode = d.mode;
    }
    refresh(app);
}

/// 按当前设置 + 已知日志信号，重新判定并广播
pub fn refresh(app: &AppHandle) {
    let (cfg, logs_mode, token, host) = {
        let st = app.state::<AppState>();
        let cfg = st.settings.lock().unwrap().clone();
        let g = rt();
        (cfg, g.logs_mode, g.token.clone(), g.host.clone())
    };
    let mut patch = game_mode::resolve(&cfg, logs_mode);
    if let Some(o) = patch.as_object_mut() {
        o.insert(
            "gameModeDetail".into(),
            serde_json::json!({ "sessionMode": token, "gateway": host, "seasonHost": "" }),
        );
    }
    // 变化才打日志：排查"模式不对"时，这行能直接说明是日志判定还是手动锁定
    let sig = format!(
        "{}|{}|{}|{}",
        patch.get("gameMode").and_then(|v| v.as_str()).unwrap_or(""),
        patch.get("gameModeSource").and_then(|v| v.as_str()).unwrap_or("默认"),
        token,
        host
    );
    let changed = {
        let mut g = rt();
        if g.last_logged == sig {
            false
        } else {
            g.last_logged = sig.clone();
            true
        }
    };
    if changed {
        crate::commands::app_log(
            app,
            &format!(
                "[mode] 当前生效 {}（{}）· Session mode={} · 网关={}",
                patch.get("gameMode").and_then(|v| v.as_str()).unwrap_or(""),
                patch
                    .get("gameModeSource")
                    .and_then(|v| v.as_str())
                    .unwrap_or("默认"),
                if token.is_empty() { "-" } else { token.as_str() },
                if host.is_empty() { "-" } else { host.as_str() }
            ),
        );
    }
    state::update(app, patch);
}

/// 换日志会话：上一局的 `Session mode` 不再算数（否则新局第一行到来之前会沿用上一局的 PVPS）。
/// 新会话的网关域名这里顺手扫一次（原版也是"读日志头尾 + 统计网关"）。
pub fn reset_for_session(app: &AppHandle) {
    let host = scan_gateway(app).unwrap_or_default();
    {
        let mut g = rt();
        g.host = host;
        g.token.clear();
        // 网关是 `Session mode` 的独立佐证：它能判出来就先判（token 到了再覆盖）
        g.logs_mode = game_mode::detect(None, Some(&g.host), None).mode;
    }
    refresh(app);
}

/// 扫最新会话的 `application_*.log`（每个文件只看末尾 4 MB），
/// 统计出现的 `gw-*.escapefromtarkov.com` 主机，返回出现次数最多的那个。
/// 只在换会话时调用一次，读盘量有上限。
fn scan_gateway(app: &AppHandle) -> Option<String> {
    use std::collections::HashMap;
    let root = {
        let st = app.state::<AppState>();
        let cfg = st.settings.lock().unwrap();
        crate::settings::s(&cfg, "logsPath").to_string()
    };
    if root.is_empty() {
        return None;
    }
    let sess = crate::watch::list_sessions(std::path::Path::new(&root))
        .into_iter()
        .next()?;
    let re = regex::Regex::new(r"gw-[a-z0-9-]+\.(?:[a-z0-9-]+\.)*escapefromtarkov\.com").ok()?;
    let mut counts: HashMap<String, usize> = HashMap::new();
    let rd = std::fs::read_dir(&sess.dir).ok()?;
    for e in rd.filter_map(|x| x.ok()) {
        let name = e.file_name().to_string_lossy().to_string();
        if !crate::watch::is_application_log(&name) {
            continue;
        }
        let Ok(f) = std::fs::File::open(e.path()) else {
            continue;
        };
        let len = f.metadata().map(|m| m.len()).unwrap_or(0);
        let from = len.saturating_sub(4 * 1024 * 1024);
        let mut text = String::new();
        {
            use std::io::{Read, Seek, SeekFrom};
            let mut f = f;
            if f.seek(SeekFrom::Start(from)).is_err() {
                continue;
            }
            let _ = f.read_to_string(&mut text);
        }
        for m in re.find_iter(&text.to_ascii_lowercase()) {
            *counts.entry(m.as_str().to_string()).or_insert(0) += 1;
        }
    }
    counts
        .into_iter()
        .max_by_key(|(_, n)| *n)
        .map(|(h, _)| h)
}

/// 启动时（还没有任何日志）先把"默认/手动锁定"广播出去，别让界面空着
pub fn init(app: &AppHandle) {
    refresh(app);
}
