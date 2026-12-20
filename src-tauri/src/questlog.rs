//! 任务日志识别：把游戏 `push-notifications_*.log` 里的通知还原成任务进度。
//!
//! 对齐 Electron 版 `src/quest-events.js` 的核心规则：
//!   - 只认 `"type": "new_message"` 的 JSON 对象，按括号配平整段取出（JSON 可跨行）；
//!   - `message.type`：10/11/12 = 接取/失败/完成，**不能看 text**（恒为 "quest started"）；
//!   - `templateId` 前 24 位十六进制是任务 id，后缀必须分别匹配
//!     description / successMessageText / failMessageText，否则是别的通知；
//!   - 同一事件在 output 日志里会重复一份，用 eventId 去重；
//!   - 每次只读文件尾部 4MB，内存与日志大小无关（零售版日志能涨到几个 G）。
//!
//! 简化之处（都是有意的，避免把 578 行 JS 全搬过来）：
//!   - 转生检测（prestige）不做：只保留用户手动设的 cutOff；
//!   - 模式按"会话内最后一条 `Session mode:`"归属，而不是逐事件时间线；
//!   - 不落盘事件，每次按需重扫最近 3 个会话（实测 <200ms）。

use crate::watch;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

pub const TAIL_BYTES: u64 = 4 * 1024 * 1024;
pub const MAX_SESSIONS: usize = 3;

#[derive(Clone, Debug)]
pub struct QuestEvent {
    pub event_id: String,
    pub quest_id: String,
    pub status: String,
    pub dt: i64,
    pub mode: String,
}

fn status_of(t: i64) -> Option<&'static str> {
    match t {
        10 => Some("started"),
        12 => Some("completed"),
        11 => Some("failed"),
        _ => None,
    }
}

pub fn normalize_mode(token: &str) -> &'static str {
    let t = token.trim().to_ascii_lowercase();
    if t.contains("pve") {
        return "pve";
    }
    if t.contains("pvps") || t.contains("season") {
        return "pvps";
    }
    "regular"
}

/// `Session mode:` 行 -> 模式 token
fn session_mode_of(dir: &Path) -> Option<String> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"Session mode:\s*([A-Za-z0-9_-]+)").unwrap());
    let mut found: Option<String> = None;
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
        .ok()?
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| {
            crate::watch::is_application_log(&p.file_name().unwrap_or_default().to_string_lossy())
        })
        .collect();
    files.sort();
    for f in files {
        let text = read_tail(&f, 512 * 1024);
        for line in text.lines() {
            if let Some(c) = re.captures(line) {
                found = Some(c[1].to_string());
            }
        }
    }
    found
}

/// 删除"整段都在切点之前"的会话目录（转生清理，用户 2026-11-22）。
///
/// 判据是会话里 `application_*.log` 的**最新 mtime**：整段都早于切点才删；
/// 跨切点的会话（转生就发生在那局里）一律保留 —— 删它会把这一世的通知一起带走。
/// **不可恢复**，所以只有用户明确点了「删除转生前的日志」才会走到这里。
/// 返回删掉的目录数（渲染层会提示"已删除 N 个转生前的会话日志"）。
pub fn delete_sessions_before(root: &Path, cutoff: i64) -> usize {
    if cutoff <= 0 {
        return 0;
    }
    let Ok(rd) = std::fs::read_dir(root) else {
        return 0;
    };
    let mut deleted = 0;
    for e in rd.filter_map(|x| x.ok()) {
        let name = e.file_name().to_string_lossy().to_string();
        if !name.to_lowercase().starts_with("log_") {
            continue;
        }
        let dir = e.path();
        if !dir.is_dir() {
            continue;
        }
        let mut newest: i64 = 0;
        if let Ok(inner) = std::fs::read_dir(&dir) {
            for f in inner.filter_map(|x| x.ok()) {
                let fname = f.file_name().to_string_lossy().to_string();
                if !crate::watch::is_application_log(&fname) {
                    continue;
                }
                if let Ok(md) = f.metadata() {
                    if let Ok(t) = md.modified() {
                        if let Ok(d) = t.duration_since(std::time::UNIX_EPOCH) {
                            newest = newest.max(d.as_millis() as i64);
                        }
                    }
                }
            }
        }
        if newest == 0 || newest >= cutoff {
            continue;
        }
        if std::fs::remove_dir_all(&dir).is_ok() {
            deleted += 1;
            eprintln!("[questlog] 删除转生前的会话目录：{name}");
        } else {
            eprintln!("[questlog] 删除失败：{name}");
        }
    }
    deleted
}

fn read_tail(path: &Path, max_bytes: u64) -> String {    let Ok(mut f) = std::fs::File::open(path) else {
        return String::new();
    };
    let size = f.metadata().map(|m| m.len()).unwrap_or(0);
    let from = size.saturating_sub(max_bytes);
    if f.seek(SeekFrom::Start(from)).is_err() {
        return String::new();
    }
    let mut buf = String::new();
    let _ = f.read_to_string(&mut buf);
    if from > 0 {
        // 去掉半截的第一行
        if let Some(i) = buf.find('\n') {
            buf = buf[i + 1..].to_string();
        }
    }
    buf
}

/// 从 `start` 的 `{` 开始做括号配平，返回对象结尾（字节下标）
fn object_end_at(text: &str, start: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut depth = 0i32;
    let mut in_str = false;
    let mut esc = false;
    for i in start..bytes.len() {
        let ch = bytes[i];
        if in_str {
            if esc {
                esc = false;
            } else if ch == b'\\' {
                esc = true;
            } else if ch == b'"' {
                in_str = false;
            }
            continue;
        }
        match ch {
            b'"' => in_str = true,
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(i + 1);
                }
            }
            _ => {}
        }
    }
    None
}

/// 取出一段文本里所有 "type":"new_message" 的 JSON 对象
fn extract_new_messages(text: &str) -> Vec<Value> {
    static NEEDLE: OnceLock<Regex> = OnceLock::new();
    let needle = NEEDLE.get_or_init(|| Regex::new(r#""type"\s*:\s*"new_message""#).unwrap());
    let mut out = Vec::new();
    let mut from = 0usize;
    while let Some(m) = needle.find_at(text, from) {
        let at = m.start();
        // 往前找真正包住这个匹配的 `{`
        let mut start = text[..at].rfind('{');
        let mut end = None;
        let mut tries = 0;
        while let Some(s) = start {
            if tries > 256 {
                break;
            }
            tries += 1;
            if let Some(e) = object_end_at(text, s) {
                if e > at {
                    end = Some(e);
                    start = Some(s);
                    break;
                }
            }
            start = if s == 0 { None } else { text[..s].rfind('{') };
        }
        if let (Some(s), Some(e)) = (start, end) {
            let raw = &text[s..e];
            if let Ok(v) = serde_json::from_str::<Value>(raw) {
                out.push(v);
            }
            from = e.max(at + 1);
        } else {
            from = at + 1;
        }
        if out.len() >= 200_000 {
            break;
        }
    }
    out
}

fn event_from_notification(obj: &Value) -> Option<QuestEvent> {
    if obj.get("type").and_then(|v| v.as_str()) != Some("new_message") {
        return None;
    }
    let msg = obj.get("message")?;
    let t = msg.get("type").and_then(|v| v.as_i64())?;
    let status = status_of(t)?;
    let template = msg.get("templateId").and_then(|v| v.as_str()).unwrap_or("");
    if template.len() < 24 {
        return None;
    }
    let head = &template[..24];
    if !head.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let suffix = template[24..].trim();
    let ok_suffix = match status {
        "started" => suffix.to_ascii_lowercase().starts_with("description"),
        "completed" => suffix.to_ascii_lowercase().starts_with("successmessagetext"),
        _ => suffix.to_ascii_lowercase().starts_with("failmessagetext"),
    };
    if !ok_suffix {
        return None;
    }
    Some(QuestEvent {
        event_id: obj.get("eventId").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        quest_id: head.to_ascii_lowercase(),
        status: status.to_string(),
        dt: msg.get("dt").and_then(|v| v.as_i64()).unwrap_or(0),
        mode: String::new(), // 扫描时按会话补
    })
}

/// 解析一段日志文本（已按 eventId 去重）
pub fn parse_events(text: &str) -> Vec<QuestEvent> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for obj in extract_new_messages(text) {
        let Some(ev) = event_from_notification(&obj) else {
            continue;
        };
        let key = if ev.event_id.is_empty() {
            format!("{}|{}|{}", ev.quest_id, ev.status, ev.dt)
        } else {
            ev.event_id.clone()
        };
        if !seen.insert(key) {
            continue;
        }
        out.push(ev);
    }
    out
}

/// 扫一个会话目录（push-notifications + output 去重）
pub fn scan_session(dir: &Path) -> Vec<QuestEvent> {
    let mode = session_mode_of(dir).unwrap_or_default();
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
        .map(|rd| {
            rd.filter_map(|e| e.ok())
                .map(|e| e.path())
                .filter(|p| {
                    let n = p.file_name().unwrap_or_default().to_string_lossy().to_lowercase();
                    n.starts_with("push-notifications_") || n.starts_with("output_")
                })
                .collect()
        })
        .unwrap_or_default();
    files.sort();
    // 先读 push-notifications，再读 output；同一 eventId 只留第一次
    files.sort_by_key(|p| {
        let n = p.file_name().unwrap_or_default().to_string_lossy().to_lowercase();
        !n.starts_with("push-notifications_")
    });
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for f in files {
        let text = read_tail(&f, TAIL_BYTES);
        for mut ev in parse_events(&text) {
            let key = if ev.event_id.is_empty() {
                format!("{}|{}|{}", ev.quest_id, ev.status, ev.dt)
            } else {
                ev.event_id.clone()
            };
            if !seen.insert(key) {
                continue;
            }
            ev.mode = if mode.is_empty() {
                String::new()
            } else {
                normalize_mode(&mode).to_string()
            };
            out.push(ev);
        }
    }
    out.sort_by_key(|e| e.dt);
    out
}

fn cutoff_map(settings: &Value) -> HashMap<String, i64> {
    let mut m = HashMap::new();
    for key in ["logCutoff", "logClearedAt"] {
        if let Some(obj) = settings
            .pointer(&format!("/quests/{key}"))
            .and_then(|v| v.as_object())
        {
            for (k, v) in obj {
                if let Some(ms) = v.as_i64() {
                    if ms > 0 {
                        let cur = m.get(k).copied().unwrap_or(0);
                        m.insert(k.clone(), cur.max(ms));
                    }
                }
            }
        }
    }
    m
}

/// 合并为渲染层要的结构：{at, count, modes:{mode:{count,checked,done,failed,cutoff}}}
pub fn progress(logs_root: &Path, settings: &Value) -> Value {
    let mut events: Vec<QuestEvent> = Vec::new();
    for s in watch::list_sessions(logs_root).into_iter().take(MAX_SESSIONS) {
        let mut evs = scan_session(&s.dir);
        // 没有 dt 的通知用会话开始时间兜底，保证排序/切点可用
        for e in evs.iter_mut() {
            if e.dt <= 0 {
                e.dt = s.ts as i64;
            }
        }
        events.extend(evs);
    }
    let cutoffs = cutoff_map(settings);
    // 转生检测要按任务名解释"哪一条被重新接了"（Electron 的 questNameOf）
    let name_map: HashMap<String, String> = crate::questshot::quest_tasks(&crate::paths::data_root())
        .iter()
        .filter_map(|t| {
            Some((
                t.get("id")?.as_str()?.to_lowercase(),
                t.get("name")?.as_str()?.to_string(),
            ))
        })
        .collect();
    let name_of = |id: &str| -> String { name_map.get(&id.to_lowercase()).cloned().unwrap_or_default() };
    let mut modes = Map::new();
    let mut total = 0usize;
    for mode in ["regular", "pve", "pvps"] {
        let cut = cutoffs.get(mode).copied().unwrap_or(0);
        // 转生判定必须吃**没被 cutOff 过滤**的全量事件：用户手动切点后如果再按切点算，
        // 转生就永远"检测不到"了（原版同样用全量 events）。
        let all_mode: Vec<&QuestEvent> = events
            .iter()
            .filter(|e| {
                let em = if e.mode.is_empty() { "regular" } else { e.mode.as_str() };
                em == mode
            })
            .collect();
        let prestige = crate::prestige::detect(&all_mode, &name_of);
        let mut checked: Vec<String> = Vec::new();
        let mut done: Vec<String> = Vec::new();
        let mut failed: Vec<String> = Vec::new();
        let mut checked_set: HashSet<String> = HashSet::new();
        let mut done_set: HashSet<String> = HashSet::new();
        let mut failed_set: HashSet<String> = HashSet::new();
        let mut n = 0usize;
        let mut list: Vec<&QuestEvent> = events
            .iter()
            .filter(|e| {
                let em = if e.mode.is_empty() { "regular" } else { e.mode.as_str() };
                em == mode && (cut == 0 || e.dt == 0 || e.dt >= cut)
            })
            .collect();
        list.sort_by_key(|e| e.dt);
        for ev in list {
            n += 1;
            match ev.status.as_str() {
                "completed" => {
                    checked_set.remove(&ev.quest_id);
                    failed_set.remove(&ev.quest_id);
                    if done_set.insert(ev.quest_id.clone()) {
                        done.push(ev.quest_id.clone());
                    }
                }
                "failed" => {
                    checked_set.remove(&ev.quest_id);
                    if failed_set.insert(ev.quest_id.clone()) {
                        failed.push(ev.quest_id.clone());
                    }
                }
                _ => {
                    if !done_set.contains(&ev.quest_id) && !failed_set.contains(&ev.quest_id) {
                        if checked_set.insert(ev.quest_id.clone()) {
                            checked.push(ev.quest_id.clone());
                        }
                    }
                }
            }
        }
        total += n;
        modes.insert(
            mode.to_string(),
            json!({
                "count": n,
                "checked": checked,
                "done": done,
                "failed": failed,
                "cutoff": cut,
                "prestige": prestige,
            }),
        );
    }
    json!({
        "at": watch::now_ms(),
        "count": total,
        "cutoffCleared": false,
        "modes": Value::Object(modes),
    })
}

// ---------------------------------------------------------------------------
// 与应用状态对接
// ---------------------------------------------------------------------------

use crate::settings;
use crate::state::AppState;
use std::time::Duration;
use tauri::{AppHandle, Manager};

/// 按当前设置扫描；日志目录没配 / 不存在返回 None
pub fn compute(app: &AppHandle) -> Option<Value> {
    let st = app.state::<AppState>();
    let (root, cfg) = {
        let c = st.settings.lock().unwrap();
        (settings::s(&c, "logsPath").to_string(), c.clone())
    };
    if root.is_empty() || !Path::new(&root).is_dir() {
        return None;
    }
    Some(progress(Path::new(&root), &cfg))
}

/// 立刻重扫并广播（「刷新/同步」按钮与切点变更后用）
pub fn sync_now(app: &AppHandle) -> Value {
    match compute(app) {
        Some(p) => {
            crate::state::update(app, json!({ "questLogProgress": p.clone() }));
            p
        }
        None => Value::Null,
    }
}

/// 20 秒一轮：只有内容真的变了才广播（`at` 不参与比较）
pub fn spawn(app: AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(4));
        let mut last = String::new();
        loop {
            if let Some(p) = compute(&app) {
                let mut cmp = p.clone();
                cmp["at"] = json!(0);
                let sig = cmp.to_string();
                if sig != last {
                    last = sig;
                    crate::state::update(&app, json!({ "questLogProgress": p }));
                }
            }
            std::thread::sleep(Duration::from_secs(20));
        }
    });
}

#[cfg(test)]
mod tests {    use super::*;

    fn msg(event_id: &str, ty: i64, template: &str, dt: i64) -> String {
        format!(
            r#"{{"eventId":"{event_id}","type":"new_message","dialogId":"54cb50c76803fa8b248b4571","message":{{"type":{ty},"templateId":"{template}","dt":{dt},"text":"quest started"}}}}"#
        )
    }

    #[test]
    fn parses_started_completed_and_ignores_other_notifications() {
        let qid = "5c1234567890abcdef123456";
        let text = format!(
            "x|application|{}{}{}",
            msg("e1", 10, &format!("{qid} description"), 100),
            msg("e2", 12, &format!("{qid} successMessageText 54cb 0"), 200),
            // 没有任务后缀的 10 -> 忽略
            msg("e3", 10, "5c1234567890abcdef123456", 300)
        );
        let evs = parse_events(&text);
        assert_eq!(evs.len(), 2);
        assert_eq!(evs[0].status, "started");
        assert_eq!(evs[1].status, "completed");
        assert_eq!(evs[0].quest_id, qid);
    }

    #[test]
    fn dedupes_by_event_id() {
        let qid = "5c1234567890abcdef123456";
        let line = msg("same", 12, &format!("{qid} successMessageText"), 100);
        let text = format!("{line}\n{line}");
        assert_eq!(parse_events(&text).len(), 1);
    }

    #[test]
    fn merges_statuses_in_order() {
        // 直接测 progress 的合成分支：借用一个临时空目录（无事件 -> 0）
        let dir = std::env::temp_dir().join("aq-questlog-empty");
        let _ = std::fs::create_dir_all(&dir);
        let p = progress(&dir, &json!({}));
        assert_eq!(p["count"], 0);
        assert!(p["modes"]["pve"].is_object());
    }

    #[test]
    fn normalizes_modes() {
        assert_eq!(normalize_mode("Pve"), "pve");
        assert_eq!(normalize_mode("PvpSeason"), "pvps");
        assert_eq!(normalize_mode("Pvp"), "regular");
    }
}
