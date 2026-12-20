//! 解析器：截图文件名 -> 坐标；游戏日志行 -> 地图事件。
//!
//! 逐条对应 Electron 版的 src/constants.js + src/parsers.js。映射表跟着原项目走，
//! 日志里出现新图时只需要在这两个函数里补一行。

use regex::Regex;
use serde_json::{json, Value};
use std::sync::OnceLock;

/// bundle 名（已去掉 _preset）-> raidCode
pub fn bundle_to_raidcode(key: &str) -> Option<&'static str> {
    Some(match key {
        "city_1st_iteration" | "city" => "TarkovStreets",
        "customs" => "bigmap",
        "factory_day" => "factory4_day",
        "factory_night" => "factory4_night",
        "laboratory" => "laboratory",
        "factory_event" => "factory_event",
        "laboratory_event" => "laboratory_event",
        "labyrinth" => "Labyrinth",
        "lighthouse" => "Lighthouse",
        "rezerv_base" => "RezervBase",
        "sandbox" => "Sandbox",
        "sandbox_high" => "Sandbox_high",
        "sandbox_start" | "sandbox_sl" => "Sandbox_start",
        "shopping_mall" => "Interchange",
        "shoreline" => "Shoreline",
        "woods" => "Woods",
        "icebreaker" => "Icebreaker",
        _ => return None,
    })
}

/// 同一行末尾 rcid 资源名 -> raidCode（第二信号）
pub fn rcid_to_raidcode(key: &str) -> Option<&'static str> {
    Some(match key {
        "bigmap" => "bigmap",
        "city" => "TarkovStreets",
        "factory_day" => "factory4_day",
        "factory_night" => "factory4_night",
        "factory_event" => "factory_event",
        "laboratory" => "laboratory",
        "laboratory_event" => "laboratory_event",
        "labyrinth" => "Labyrinth",
        "lighthouse" => "Lighthouse",
        "rezerv_base" => "RezervBase",
        "sandbox" => "Sandbox",
        "sandbox_high" => "Sandbox_high",
        "sandbox_sl" => "Sandbox_start",
        "shopping_mall" => "Interchange",
        "shoreline" => "Shoreline",
        "woods" => "Woods",
        _ => return None,
    })
}

/// raidCode -> maps-dump 里的 detail.key
pub const RAIDCODE_MAPKEY_TABLE: &[(&str, &str)] = &[
    ("Sandbox", "ground-zero"),
    ("Sandbox_high", "ground-zero"),
    ("Sandbox_start", "ground-zero"),
    ("bigmap", "customs"),
    ("factory4_day", "factory"),
    ("factory4_night", "factory"),
    ("factory_event", "factory"),
    ("laboratory", "the-lab"),
    ("laboratory_event", "the-lab"),
    ("Woods", "woods"),
    ("Interchange", "interchange"),
    ("Shoreline", "shoreline"),
    ("RezervBase", "reserve"),
    ("Lighthouse", "lighthouse"),
    ("TarkovStreets", "streets-of-tarkov"),
    ("Labyrinth", "the-labyrinth"),
    ("Icebreaker", "icebreaker"),
];

pub fn raidcode_to_mapkey(code: &str) -> Option<&'static str> {
    RAIDCODE_MAPKEY_TABLE
        .iter()
        .find(|(k, _)| *k == code)
        .map(|(_, v)| *v)
}

/// 大小写不敏感兜底（日志里破冰船实际写 Icebreaker，表里曾经是小写）
pub fn raidcode_to_mapkey_ci(code: &str) -> Option<&'static str> {
    raidcode_to_mapkey(code).or_else(|| {
        RAIDCODE_MAPKEY_TABLE
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(code))
            .map(|(_, v)| *v)
    })
}

/// raidCode -> 地图 detail.id（只给和主图共用 key 的活动变体图用）
pub fn raidcode_to_mapid(code: &str) -> Option<&'static str> {
    Some(match code {
        "factory_event" => "halloween-factory",
        "laboratory_event" => "halloween-laboratory",
        _ => return None,
    })
}

/// bundle 名 / rcid -> raidCode：两种命名都试，最后用 rcid 兜底。
pub fn resolve_raid_code(base: &str, rcid: Option<&str>) -> Option<&'static str> {
    let b = base.to_lowercase();
    let b = b.strip_suffix("_preset").unwrap_or(&b).to_string();
    if !b.is_empty() {
        if let Some(v) = bundle_to_raidcode(&format!("{b}_preset")) {
            return Some(v);
        }
        if let Some(v) = bundle_to_raidcode(&b) {
            return Some(v);
        }
    }
    let r = rcid.unwrap_or("").to_lowercase();
    if !r.is_empty() {
        if let Some(v) = rcid_to_raidcode(&r) {
            return Some(v);
        }
        let no_us = r.replace('_', "");
        if let Some(v) = rcid_to_raidcode(&no_us) {
            return Some(v);
        }
    }
    None
}

fn num_or_none(s: &str) -> Option<f64> {
    let v: f64 = s.trim().parse().ok()?;
    if v.is_finite() {
        Some(v)
    } else {
        None
    }
}

/// 解析截图文件名 -> {x, y, z, quaternion, file, extra?}
pub fn parse_screenshot_filename(name: &str) -> Option<Value> {
    if !name.to_lowercase().ends_with(".png") {
        return None;
    }
    static STRICT: OnceLock<Regex> = OnceLock::new();
    static TOLERANT: OnceLock<Regex> = OnceLock::new();
    let strict = STRICT.get_or_init(|| {
        Regex::new(r"([0-9.-]+),\s*([0-9.-]+),\s*([0-9.-]+)_([0-9.-]+),\s*([0-9.-]+),\s*([0-9.-]+),\s*([0-9.-]+)")
            .unwrap()
    });
    let tolerant = TOLERANT.get_or_init(|| {
        Regex::new(r"(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)_\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)")
            .unwrap()
    });
    let caps = strict.captures(name).or_else(|| tolerant.captures(name))?;
    let mut vals = [0f64; 7];
    for i in 0..7 {
        vals[i] = num_or_none(caps.get(i + 1)?.as_str())?;
    }
    let mut out = json!({
        "x": vals[0],
        "y": vals[1],
        "z": vals[2],
        "quaternion": [vals[3], vals[4], vals[5], vals[6]],
        "file": name,
    });
    // 文件名里四元数之后还可能有一段数字（如 _15.47），保留备用
    if let Some(t) = tolerant.captures(name) {
        if let Some(m) = t.get(0) {
            let rest = &name[m.end()..];
            if let Some(nm) = Regex::new(r"-?\d+(?:\.\d+)?").unwrap().find(rest) {
                if let Some(n) = num_or_none(nm.as_str()) {
                    out["extra"] = json!(n);
                }
            }
        }
    }
    Some(out)
}

/// 四元数 -> 偏航角（度）。和 Electron 版 src/projection.js 的 quaternionToEuler[0] 等价。
pub fn quaternion_yaw_deg(q: &[f64]) -> Option<f64> {
    if q.len() < 4 {
        return None;
    }
    let (t, n, r, i) = (q[0], q[1], q[2], q[3]);
    let yaw = (2.0 * (i * n + t * r)).atan2(1.0 - 2.0 * (r * r + n * n));
    Some(yaw * 180.0 / std::f64::consts::PI)
}

/// 解析一行游戏日志 -> 事件（type 字段决定后续处理）
pub fn parse_log_line(line: &str) -> Option<Value> {
    if line.trim().is_empty() {
        return None;
    }
    static TS: OnceLock<Regex> = OnceLock::new();
    static SESSION_MODE: OnceLock<Regex> = OnceLock::new();
    static PRESET: OnceLock<Regex> = OnceLock::new();
    static RCID: OnceLock<Regex> = OnceLock::new();
    static GAME_CREATE: OnceLock<Regex> = OnceLock::new();
    static TRANSIT: OnceLock<Regex> = OnceLock::new();
    static PHASE: OnceLock<Regex> = OnceLock::new();
    static PROFILE: OnceLock<Regex> = OnceLock::new();

    let ts_re = TS.get_or_init(|| Regex::new(r"^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?)\|").unwrap());
    let ts = ts_re
        .captures(line)
        .and_then(|c| c.get(1).map(|m| m.as_str().to_string()));

    // 0) Session mode: Pve / Regular / PvpSeason
    let sm = SESSION_MODE.get_or_init(|| Regex::new(r"Session mode:\s*([A-Za-z0-9_-]+)").unwrap());
    if let Some(c) = sm.captures(line) {
        return Some(json!({ "type": "session-mode", "ts": ts, "mode": &c[1] }));
    }

    // 1) scene preset path:maps/factory_day_preset.bundle rcid:...
    let preset = PRESET.get_or_init(|| Regex::new(r"scene preset path:\s*maps/([A-Za-z0-9_]+)\.bundle").unwrap());
    if let Some(c) = preset.captures(line) {
        let bundle = c[1].to_string();
        let bundle_name = bundle
            .strip_suffix("_preset")
            .unwrap_or(&bundle)
            .to_string();
        let rcid_re = RCID.get_or_init(|| Regex::new(r"rcid:\s*([A-Za-z0-9_]+)").unwrap());
        let rcid = rcid_re.captures(line).map(|x| x[1].to_string());
        let raid_code = resolve_raid_code(&bundle_name, rcid.as_deref());
        return Some(json!({
            "type": "scene-preset",
            "ts": ts,
            "bundleName": bundle_name,
            "bundle": bundle,
            "rcid": rcid,
            "raidCode": raid_code,
        }));
    }

    // 2) TRACE-NetworkGameCreate ... Location: factory4_day
    let gc = GAME_CREATE.get_or_init(|| {
        Regex::new(r"TRACE-NetworkGameCreate[\s\S]*?Location:\s*([A-Za-z0-9_]+)").unwrap()
    });
    if let Some(c) = gc.captures(line) {
        return Some(json!({ "type": "network-game-create", "ts": ts, "raidCode": &c[1] }));
    }

    // 3) LocationLoaded
    if line.contains("LocationLoaded:") {
        return Some(json!({ "type": "location-loaded", "ts": ts }));
    }

    // 4) [Transit] ... Locations: factory4_day ->
    let tr = TRANSIT.get_or_init(|| {
        Regex::new(r"\[Transit\][\s\S]*?Locations:\s*([A-Za-z0-9_]+)\s*->").unwrap()
    });
    if let Some(c) = tr.captures(line) {
        return Some(json!({ "type": "transit", "ts": ts, "fromRaidCode": &c[1] }));
    }

    // 5) 匹配 / 进图阶段
    let ph = PHASE.get_or_init(|| {
        Regex::new(r"\|application\|(Matching with group id:\s*(\d+)|MatchingCompleted:|GamePrepared:|GameCreated:|GamePooled:|GameRunned:|GameSpawn:|PlayerSpawnEvent:|GameSpawned:|GameStarting:|GameStarted:)").unwrap()
    });
    if let Some(c) = ph.captures(line) {
        let token = c.get(1).map(|m| m.as_str()).unwrap_or("");
        if token.starts_with("Matching with group id") {
            return Some(json!({
                "type": "matching-start",
                "ts": ts,
                "groupId": c.get(2).map(|m| m.as_str().to_string()),
            }));
        }
        let kind = match token {
            "MatchingCompleted:" => "matching-completed",
            "GamePrepared:" => "game-prepared",
            "GameCreated:" => "game-created",
            "GamePooled:" => "game-pooled",
            "GameRunned:" => "game-runned",
            "GameSpawn:" => "game-spawn",
            "PlayerSpawnEvent:" => "player-spawn",
            "GameSpawned:" => "game-spawned",
            "GameStarting:" => "game-starting",
            "GameStarted:" => "game-started",
            _ => "raid-phase",
        };
        return Some(json!({ "type": kind, "ts": ts, "token": token }));
    }

    // 6) 本局结束最干净的信号
    let profile = PROFILE.get_or_init(|| Regex::new(r"\|application\|CompleteSelectedProfile\b").unwrap());
    if profile.is_match(line) {
        return Some(json!({ "type": "profile-selected", "ts": ts }));
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn screenshot_name_is_parsed() {
        let v = parse_screenshot_filename(
            "2026-09-07[23-05]_58.02, 1.75, 49.47_0.01518, 0.90924, -0.03197, 0.41476_15.47 (0).png",
        )
        .expect("应能解析");
        assert!((v["x"].as_f64().unwrap() - 58.02).abs() < 1e-6);
        assert!((v["z"].as_f64().unwrap() - 49.47).abs() < 1e-6);
        assert_eq!(v["quaternion"].as_array().unwrap().len(), 4);
    }

    #[test]
    fn screenshot_name_without_coords_is_rejected() {
        assert!(parse_screenshot_filename("2026-09-07[23-05]_abc (0).png").is_none());
        assert!(parse_screenshot_filename("readme.txt").is_none());
    }

    #[test]
    fn log_scene_preset_maps_to_raid_code() {
        let line = "2026-09-07 23:18:12.829|1.0.5.0.45581|Info|application|scene preset path:maps/factory_day_preset.bundle rcid:factory_day.scenespreset.asset";
        let ev = parse_log_line(line).expect("应能解析");
        assert_eq!(ev["type"], "scene-preset");
        assert_eq!(ev["raidCode"], "factory4_day");
        assert_eq!(ev["bundleName"], "factory_day");
    }

    #[test]
    fn log_shopping_mall_without_preset_suffix() {
        let line = "scene preset path:maps/shopping_mall.bundle rcid:shopping_mall.scenespreset.asset";
        let ev = parse_log_line(line).unwrap();
        assert_eq!(ev["raidCode"], "Interchange");
    }

    #[test]
    fn log_icebreaker_is_recognized() {
        let line = "scene preset path:maps/icebreaker.bundle rcid:Icebreaker.ScenesPreset.asset";
        let ev = parse_log_line(line).unwrap();
        assert_eq!(ev["raidCode"], "Icebreaker");
    }

    #[test]
    fn log_phases_and_session_mode() {
        let ev = parse_log_line("2026-09-07 23:18:12.829|x|Info|application|GameSpawned: 10.3").unwrap();
        assert_eq!(ev["type"], "game-spawned");
        let ev = parse_log_line("2026-09-07 23:18:12.829|x|Info|application|Matching with group id: 5512").unwrap();
        assert_eq!(ev["type"], "matching-start");
        let ev = parse_log_line("2026-09-07 23:18:12.829|x|Info|application|Session mode: PvpSeason").unwrap();
        assert_eq!(ev["mode"], "PvpSeason");
        let ev = parse_log_line("2026-09-07 23:18:12.829|x|Info|application|CompleteSelectedProfile").unwrap();
        assert_eq!(ev["type"], "profile-selected");
    }

    #[test]
    fn unrelated_log_line_is_ignored() {
        assert!(parse_log_line("2026-09-07 23:18:12.829|x|Info|application|loading bundle: something").is_none());
    }

    #[test]
    fn yaw_matches_js_formula() {
        let yaw = quaternion_yaw_deg(&[0.0, 0.0, 0.0, 1.0]).unwrap();
        assert!(yaw.abs() < 1e-9);
    }
}
