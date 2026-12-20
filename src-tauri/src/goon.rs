//! 三狗（Goon Squad）追踪（对应 Electron 版 `src/goon-tracker.js` + `goon:reports` 处理器）。
//!
//! 数据来源：<https://www.eftarkov.com/goon?mode=pve&report_scope=pve_local>（本地）/ pve_online（线上），
//! 服务端渲染的 HTML：
//!   `<div class="goon-report-row"><strong>海关</strong><span>线上</span><span>上报人</span><time>11 分钟前</time>`
//!
//! **只做 PVE**（用户 2026-11-22：「PVP 和 PVPS 不做这个功能」）。
//! 提醒口径（用户 2026-11-26）：**只认「本图 + 一小时内」** 的上报，本地/线上都算。

use crate::state::AppState;
use crate::watch::now_ms;
use serde_json::{json, Value};
use std::sync::OnceLock;
use std::time::Duration;
use tauri::{AppHandle, Manager};

/// 三狗会刷的四张图：站点上的中文名 -> 内部 mapKey
pub const GOON_MAP_KEYS: [(&str, &str); 4] = [
    ("海关", "customs"),
    ("森林", "woods"),
    ("灯塔", "lighthouse"),
    ("海岸线", "shoreline"),
];

/// 两个上报范围（都在 PVE 下）
const GOON_SCOPES: [(&str, &str, &str); 2] = [
    (
        "pve_local",
        "本地",
        "https://www.eftarkov.com/goon?mode=pve&report_scope=pve_local",
    ),
    (
        "pve_online",
        "线上",
        "https://www.eftarkov.com/goon?mode=pve&report_scope=pve_online",
    ),
];

/// 只认「本图 + 一小时内」的报告
pub const ALERT_WINDOW_MIN: f64 = 60.0;
/// 弹窗里列几条
const SHOW_ROWS: usize = 7;
/// 最近几条（旧口径遗留字段，渲染层弹窗文案会用到长度）
const RECENT_ROWS: usize = 3;

fn row_re() -> &'static regex::Regex {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| {
        regex::Regex::new(
            r#"class="goon-report-row"><strong>([^<]*)</strong><span>([^<]*)</span><span>([^<]*)</span><time>([^<]*)</time>"#,
        )
        .expect("goon row regex")
    })
}

fn map_key_of(name: &str) -> Option<&'static str> {
    GOON_MAP_KEYS
        .iter()
        .find(|(cn, _)| *cn == name)
        .map(|(_, key)| *key)
}

/// 相对时间 -> 分钟数（"11 分钟前" = 11）。认不出来给 None（排序时排到最后）。
pub fn parse_ago_minutes(text: &str) -> Option<f64> {
    let s = text.trim();
    if s.is_empty() {
        return None;
    }
    if s.contains("刚刚") || s.contains("刚才") {
        return Some(0.0);
    }
    let re = regex::Regex::new(r"(\d+(?:\.\d+)?)\s*(秒|分钟|分|小时|时|天|周)").ok()?;
    let caps = re.captures(s)?;
    let n: f64 = caps.get(1)?.as_str().parse().ok()?;
    Some(match caps.get(2)?.as_str() {
        "秒" => n / 60.0,
        "分钟" | "分" => n,
        "小时" | "时" => n * 60.0,
        "天" => n * 1440.0,
        "周" => n * 10080.0,
        _ => return None,
    })
}

/// 解析一个上报页
pub fn parse_reports(html: &str, scope_label: &str) -> Vec<Value> {
    row_re()
        .captures_iter(html)
        .map(|c| {
            let map = c[1].trim().to_string();
            let ago = c[4].trim().to_string();
            json!({
                "map": map,
                "mapKey": map_key_of(&map),
                "env": c[2].trim(),
                "reporter": c[3].trim(),
                "agoText": ago,
                "minutes": parse_ago_minutes(&ago),
                "scope": scope_label,
            })
        })
        .collect()
}

fn scope_of(r: &Value) -> &str {
    let s = r
        .get("scope")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| r.get("env").and_then(|v| v.as_str()))
        .unwrap_or("");
    match s {
        "本地" | "pve_local" => "local",
        "线上" | "pve_online" => "online",
        _ => "other",
    }
}

fn minutes_key(r: &Value) -> f64 {
    r.get("minutes")
        .and_then(|v| v.as_f64())
        .unwrap_or(f64::INFINITY)
}

fn take(list: &[Value], n: usize) -> Vec<Value> {
    list.iter().take(n).cloned().collect()
}

/// 判断要不要提醒 + 拼出弹窗需要的数据。
///
/// **两条规则分开算**（用户 2026-11-22），但窗口统一成 60 分钟（用户 2026-11-26）：
///   - 本地：三狗只轮换一张图；
///   - 线上：因为有预创建房间，三狗会同时刷在多张图。
pub fn pick_alert(reports: &[Value], map_key: Option<&str>) -> Value {
    let mut all: Vec<Value> = reports
        .iter()
        .filter(|r| r.get("map").and_then(|v| v.as_str()).map(|s| !s.is_empty()).unwrap_or(false))
        .cloned()
        .collect();
    all.sort_by(|a, b| {
        minutes_key(a)
            .partial_cmp(&minutes_key(b))
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    let local: Vec<Value> = all.iter().filter(|r| scope_of(r) == "local").cloned().collect();
    let online: Vec<Value> = all.iter().filter(|r| scope_of(r) == "online").cloned().collect();

    let in_window = |r: &Value| -> bool {
        match map_key {
            Some(k) => {
                r.get("mapKey").and_then(|v| v.as_str()) == Some(k)
                    && r.get("minutes").and_then(|v| v.as_f64()).map(|m| m <= ALERT_WINDOW_MIN).unwrap_or(false)
            }
            None => false,
        }
    };
    let local_hits: Vec<Value> = local.iter().filter(|r| in_window(r)).cloned().collect();
    let online_hits: Vec<Value> = online.iter().filter(|r| in_window(r)).cloned().collect();
    let local_count = local_hits.len();
    let online_count = online_hits.len();
    let reason = if local_count > 0 && online_count > 0 {
        Value::from("both")
    } else if local_count > 0 {
        Value::from("local")
    } else if online_count > 0 {
        Value::from("online")
    } else {
        Value::Null
    };

    let mut scopes: Vec<String> = Vec::new();
    for r in local_hits.iter().chain(online_hits.iter()) {
        if r.get("mapKey").and_then(|v| v.as_str()) != map_key {
            continue;
        }
        let s = r
            .get("scope")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| r.get("env").and_then(|v| v.as_str()))
            .unwrap_or("");
        if !s.is_empty() && !scopes.iter().any(|x| x == s) {
            scopes.push(s.to_string());
        }
    }

    json!({
        "hit": !reason.is_null(),
        "mapKey": map_key,
        "reason": reason,
        "localCount": local_count,
        "onlineCount": online_count,
        "recent": take(&all, RECENT_ROWS),
        "list": take(&all, SHOW_ROWS),
        "localList": take(&local, SHOW_ROWS),
        "onlineList": take(&online, SHOW_ROWS),
        "count": local_count + online_count,
        "scopes": scopes,
    })
}

/// 拉两个 PVE 上报页并合并。任何一页失败就用另一页；两页都失败就返回错误。
pub fn fetch_reports() -> Result<Vec<Value>, String> {
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(8))
        .user_agent("Mozilla/5.0 (AquaMap goon-alert)")
        .build()
        .map_err(|e| e.to_string())?;
    let mut reports: Vec<Value> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    for (_scope, label, url) in GOON_SCOPES {
        match client.get(url).send() {
            Ok(resp) => {
                let status = resp.status();
                if !status.is_success() {
                    errors.push(format!("HTTP {}", status.as_u16()));
                    continue;
                }
                match resp.text() {
                    Ok(html) => reports.extend(parse_reports(&html, label)),
                    Err(e) => errors.push(e.to_string()),
                }
            }
            Err(e) => errors.push(e.to_string()),
        }
    }
    if reports.is_empty() {
        return Err(if errors.is_empty() {
            "没抓到任何上报".to_string()
        } else {
            errors.join(" / ")
        });
    }
    Ok(reports)
}

/// `goon:reports`：强制拉一次最新上报，按"只查看"的方式返回（含当前地图的命中判断）
pub fn reports(app: &AppHandle) -> Value {
    let (map_key, map_name) = {
        let st = app.state::<AppState>();
        let id = st
            .state
            .lock()
            .unwrap()
            .get("mapId")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let guard = st.maps.read().unwrap();
        let detail = id.and_then(|id| guard.as_ref().and_then(|m| m.detail_by_id(&id)).cloned());
        match detail {
            Some(d) => (
                d.get("key").and_then(|v| v.as_str()).map(|s| s.to_string()),
                d.get("name").and_then(|v| v.as_str()).map(|s| s.to_string()),
            ),
            None => (None, None),
        }
    };
    let at = now_ms();
    match fetch_reports() {
        Ok(list) => {
            let mut alert = pick_alert(&list, map_key.as_deref());
            alert["at"] = json!(at);
            alert["error"] = Value::Null;
            alert["mapName"] = json!(map_name);
            alert
        }
        Err(e) => {
            eprintln!("[goon] 拉取失败：{e}");
            json!({
                "at": at,
                "error": e,
                "hit": false,
                "mapKey": map_key,
                "mapName": map_name,
                "reason": Value::Null,
                "localCount": 0,
                "onlineCount": 0,
                "recent": [],
                "list": [],
                "localList": [],
                "onlineList": [],
                "count": 0,
                "scopes": [],
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HTML: &str = r#"<div class="goon-report-row"><strong>海关</strong><span>本地</span><span>甲</span><time>11 分钟前</time></div>
<div class="goon-report-row"><strong>森林</strong><span>本地</span><span>乙</span><time>2 小时前</time></div>
<div class="goon-report-row"><strong>海关</strong><span>线上</span><span>丙</span><time>3 分钟前</time></div>"#;

    #[test]
    fn parses_relative_times() {
        assert_eq!(parse_ago_minutes("11 分钟前"), Some(11.0));
        assert_eq!(parse_ago_minutes("2 小时前"), Some(120.0));
        assert_eq!(parse_ago_minutes("刚刚"), Some(0.0));
        assert_eq!(parse_ago_minutes("3 天前"), Some(3.0 * 1440.0));
        assert_eq!(parse_ago_minutes("不知道"), None);
    }

    #[test]
    fn parses_rows_from_html() {
        let rows = parse_reports(HTML, "本地");
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0]["map"], "海关");
        assert_eq!(rows[0]["mapKey"], "customs");
        assert_eq!(rows[0]["minutes"], 11.0);
        assert_eq!(rows[1]["minutes"], 120.0);
        assert_eq!(rows[2]["scope"], "本地"); // scope 字段取整页的标签
    }

    #[test]
    fn alert_hits_current_map_within_hour() {
        // 两个上报页各来一份：本地页三条 + 线上页三条
        let mut rows = parse_reports(HTML, "本地");
        rows.extend(parse_reports(HTML, "线上"));
        let a = pick_alert(&rows, Some("customs"));
        assert_eq!(a["hit"], true);
        assert_eq!(a["localCount"], 2);   // 11 分钟 + 3 分钟两条（本地页）
        assert_eq!(a["onlineCount"], 2);  // 线上页同样两条
        assert_eq!(a["reason"], "both");
        assert_eq!(a["localList"].as_array().unwrap().len(), 3);
        assert_eq!(a["onlineList"].as_array().unwrap().len(), 3);

        // 森林只有 2 小时前那条 -> 窗口外，不算
        let a = pick_alert(&rows, Some("woods"));
        assert_eq!(a["hit"], false);
        assert!(a["reason"].is_null());
    }

    #[test]
    fn alert_without_current_map_never_hits() {
        let rows = parse_reports(HTML, "本地");
        let a = pick_alert(&rows, None);
        assert_eq!(a["hit"], false);
        assert_eq!(a["count"], 0);
    }

    /// 真联网：`cargo test -- --ignored` 才会跑
    #[test]
    #[ignore]
    fn fetches_real_reports() {
        let rows = fetch_reports().expect("拉取 eftarkov 上报页");
        assert!(!rows.is_empty());
        assert!(rows.iter().all(|r| r["map"].as_str().unwrap_or("").len() > 0));
        let customs = pick_alert(&rows, Some("customs"));
        assert!(customs["localList"].is_array());
        assert!(customs["onlineList"].is_array());
    }
}
