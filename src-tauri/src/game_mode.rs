// 纯逻辑模块：目前只有单测和（未来的）watch.rs 接线在用，别让 dead_code 警告淹掉真正的问题
#![allow(dead_code)]

//! 游戏模式（PVP 常规 / PVE 离线 / PVPS 赛季）判定 —— 纯逻辑，可单测。
//!
//! 对齐 Electron 版 `src/game-mode.js` + `main.js` 的 `detectGameMode()` /
//! `resolvedGameMode()`。这里**不读盘、不起线程、不碰 AppHandle**：
//! 扫日志（找会话目录、读 `application_*.log` 里的 `Session mode:` 行、统计 backend 日志里的
//! 网关域名）由 watch.rs 做，扫完把两个信号丢进 `resolve_signals()`；判定结果用
//! `resolve()` 转成要写进 state 的那几个键。
//!
//! 为什么这么判（都是原版注释里记着的实测结论，别自己改回去）：
//!   - **为什么要有 PVPS**：赛季角色是独立的一套跳蚤市场，同一件物品价格和常规 PVP 差得不少，
//!     拿常规价看赛季角色等于看别人家的行情（用户原话"给地图软件加上 PVP season 的分类，就叫 PVPS"）。
//!   - **不赌具体字符串**：本机 181 个会话目录实测只有 `Session mode: Pve`(356 次) 和
//!     `Regular`(4 次)，**没有赛季样本**，所以凡是带 `season` 的都当赛季
//!     （`PvpSeason` / `Season` / `PvpSeason1` 全吃）。
//!   - **一次噪声不能翻盘**：PVE 会话实测有 1252 次 gw-pve + 2 次 gw-pvp，常规 PVP 会话偶尔
//!     去一次赛季网关问账号信息很正常。旧规则"任何一次带 season 的网关 → PVPS"导致
//!     用户 2026-11-12 报的"PVP 也被检测为 PVPS 了"。现在 token 说了算，token 认不出才看主网关。
//!   - **认不出就不猜**：两个信号都没有 → `None`，由 `resolve()` 回退默认 PVE，
//!     **不沿用上一次判定**（一次误判（比如偶发赛季网关）会一直挂着，同一个 bug 的另一半）。
//!   - 老的正则 `(Pve|Pvp)` 会把 `PvpSeason` 截成 `Pvp` → 当成常规 PVP，赛季价一套都用不上，
//!     而且一声不吭。所以别用前缀白名单，按关键词判。
//!
//! 和 `questlog::normalize_mode()` 的关系：那个是"日志会话归属"用途（认不出算 regular），
//! 是 `pub` 且被 questlog 自己的单测钉着，**不要改它**；这里的 `mode_from_token()` 照 JS 语义
//! 返回 `Option`（认不出 = None），两者用途不同别混用。

use serde_json::{json, Value};

/// 内部模式键（顺序 = 界面按钮顺序）
pub const MODES: [&str; 3] = ["regular", "pve", "pvps"];

/// **默认模式 = PVE**（用户 2026-11-12："默认模式最好改为 PVE"）。
///
/// 两层含义：新装默认锁 PVE；日志里 `Session mode` 和网关都认不出时也回退到它。
pub const DEFAULT_MODE: &str = "pve";

/// 日志判定的缓存时长（对齐 JS 的"3 秒"）。
///
/// 为什么要有：一次会话里每写一行 application 日志都会触发一次判定，而判定要 readdir +
/// stat + 读几个文件头尾 —— 不缓存等于每 700ms 轮询都把会话目录翻一遍。
pub const DETECT_CACHE_MS: i64 = 3000;

/// 是不是一个合法的模式键（`"auto"` 不是模式：它表示"看日志"）
pub fn is_mode(mode: &str) -> bool {
    MODES.contains(&mode)
}

/// 把日志里 `Session mode: X` 的那个 X 翻成内部模式键；**认不出返回 None**（照 JS 语义）。
///
/// 按关键词判而不是白名单精确匹配，见模块头"不赌具体字符串"。
/// `pvps` 单拎出来：不写这一条的话它会被下面的 `pvp` 吃成常规 PVP。
pub fn mode_from_token(token: &str) -> Option<&'static str> {
    // 对齐 JS：`String(tok || '').toLowerCase().replace(/[^a-z]/g, '')`
    let t: String = token
        .chars()
        .filter(|c| c.is_ascii_alphabetic())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    if t.is_empty() {
        return None;
    }
    // 带 season 的是赛季（`PvpSeason` / `Season` / `PvpSeason1`），
    // 但 `PveSeason` 这种"PVE 赛季"上游没有价格数据，退回 pve。
    if t.contains("season") || t == "pvps" {
        return Some(if t.contains("pve") { "pve" } else { "pvps" });
    }
    if t.contains("pve") {
        return Some("pve");
    }
    if t.contains("pvp") || t == "regular" {
        return Some("regular");
    }
    None
}

/// `mode_from_token()` 的兜底版：认不出时给默认模式（= 最终生效值的样子）。
///
/// 只用来"把已知 token 归一化"，要区分"认不出"请用 `mode_from_token()`。
pub fn normalize(token: &str) -> &'static str {
    mode_from_token(token).unwrap_or(DEFAULT_MODE)
}

/// 从 backend 日志里的网关域名推断模式：`https://gw-pve.escapefromtarkov.com/...` → `pve`。
///
/// 实测对照：`Session mode: Pve` 的会话网关都是 `gw-pve`，`Regular` 的都是 `gw-pvp`。
/// 网关是 `Session mode` 的独立佐证 —— 万一赛季走的是独立网关而 `Session mode` 还是打
/// `Regular`，这里能补上。**注意只该喂"主网关"**（出现次数最多的那个），见 `resolve_signals()`。
pub fn mode_from_gateway(host: &str) -> Option<&'static str> {
    // 对齐 JS：`/(?:^|[./])gw-([a-z0-9-]+)\./`
    let h = host.to_ascii_lowercase();
    let bytes = h.as_bytes();
    let mut from = 0;
    while let Some(p) = h[from..].find("gw-") {
        let start = from + p;
        let ok_prefix = start == 0 || matches!(bytes[start - 1], b'.' | b'/');
        if ok_prefix {
            let mut end = start + 3;
            while end < bytes.len() && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'-') {
                end += 1;
            }
            // `[a-z0-9-]+` 至少一个字符，且后面必须紧跟 '.'（否则不是子域）
            if end > start + 3 && end < bytes.len() && bytes[end] == b'.' {
                return mode_from_token(&h[start + 3..end]);
            }
        }
        from = start + 3;
    }
    None
}

/// 把两个日志信号合并成一个结论：`Session mode`（token）为主证据，网关为补充。
///
/// **必须用"主网关"**（按出现次数取出的那一个）：一个会话里会混进别的网关，拿"任何一次命中"
/// 当结论就会把常规 PVP 顶成 PVPS。token 认不出才看主网关；都认不出返回 None。
pub fn resolve_signals(token: Option<&str>, host: Option<&str>) -> Option<&'static str> {
    mode_from_token(token.unwrap_or("")).or_else(|| mode_from_gateway(host.unwrap_or("")))
}

/// 日志侧的一次判定结果：模式 + 原始证据。
///
/// 原始证据（`Session mode` / 主网关 / 闪过的赛季网关）要原样进 state：用户报
/// "认不出 PVPS"时，这几个值能直接说明是日志里压根没有赛季信息，还是我们没解析到。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LogDetect {
    /// None = 认不出（不沿用上一次，交给 `resolve()` 回退默认）
    pub mode: Option<&'static str>,
    /// `Session mode: X` 里的 X（没读到就是空串）
    pub session_mode: String,
    /// 本次会话出现次数最多的 `gw-*.escapefromtarkov.com`
    pub gateway: String,
    /// 日志里**闪过**的赛季网关。只是证据，**不参与判定**（一次噪声不该把常规 PVP 顶成 PVPS）
    pub season_host: String,
}

impl LogDetect {
    /// 要写进 `state.gameModeDetail` 的对象（渲染层设置页那行的悬浮提示读它）
    pub fn detail(&self) -> Value {
        json!({
            "sessionMode": self.session_mode,
            "gateway": self.gateway,
            "seasonHost": self.season_host,
        })
    }

    /// 判定这一步要合并进 state 的 patch（`gameModeLogs` + `gameModeDetail`）
    pub fn patch(&self) -> Value {
        json!({
            "gameModeLogs": self.mode,
            "gameModeDetail": self.detail(),
        })
    }
}

/// 汇总日志信号（纯函数：token / 主网关 / 闪过的赛季网关都是调用方读出来的）。
pub fn detect(
    session_mode: Option<&str>,
    gateway: Option<&str>,
    season_host: Option<&str>,
) -> LogDetect {
    LogDetect {
        mode: resolve_signals(session_mode, gateway),
        session_mode: session_mode.unwrap_or("").to_string(),
        gateway: gateway.unwrap_or("").to_string(),
        season_host: season_host.unwrap_or("").to_string(),
    }
}

/// 生效模式：**手动锁定 > 日志判定 > 默认(PVE)**。
///
/// 手动锁定优先：赛季角色如果日志里只写 `Regular`、主网关也还是 `gw-pvp`，那就是真没有自动信号，
/// 手动选 PVPS 是唯一的路。返回 `(模式, 来源)`，来源是渲染层显示的 `'config' | 'logs' | null(默认)`。
pub fn decide(settings: &Value, logs_mode: Option<&str>) -> (&'static str, Option<&'static str>) {
    // 只有真正的模式键才算"手动锁定"；`"auto"` / 空 / 脏数据都走日志。
    if let Some(cfg) = settings.get("gameMode").and_then(|v| v.as_str()) {
        if is_mode(cfg) {
            return (mode_from_token(cfg).unwrap_or(DEFAULT_MODE), Some("config"));
        }
    }
    // 容忍传原始 token（"Pve" / "PvpSeason"），但 `gameModeLogs` 存归一化后的键。
    if let Some(m) = logs_mode.and_then(mode_from_token) {
        return (m, Some("logs"));
    }
    (DEFAULT_MODE, None)
}

/// 按设置与日志判定当前生效模式。
///
/// 返回 `{"gameMode":"pve","gameModeSource":"logs","gameModeLogs":"pve"}` —— 就是要合并进
/// state 的那几个键（`gameModeDetail` 由 `LogDetect::patch()` 单独给，免得这里把已有的证据清掉）。
/// `logs_mode`：日志判定结果，`None` = 认不出或还没判过，两种都回退默认（JS 里
/// `undefined`（还没判）与 `null`（判过但认不出）在结果上一样，区别只是"要不要去扫日志"，
/// 扫不扫由调用方的 `DetectCache` 决定）。
pub fn resolve(settings: &Value, logs_mode: Option<&str>) -> Value {
    let (mode, source) = decide(settings, logs_mode);
    json!({
        "gameMode": mode,
        "gameModeSource": source,
        "gameModeLogs": logs_mode.and_then(mode_from_token),
    })
}

/// `resolve()` + 日志证据，一次给全（watch.rs 判定完直接 `state::update` 这个 patch）。
pub fn resolve_with_logs(settings: &Value, logs: &LogDetect) -> Value {
    let (mode, source) = decide(settings, logs.mode);
    json!({
        "gameMode": mode,
        "gameModeSource": source,
        "gameModeLogs": logs.mode,
        "gameModeDetail": logs.detail(),
    })
}

/// 判定缓存（对齐 JS 的 `modeCacheAt` / `modeCacheVal`）。
///
/// 时间由调用方传进来（`watch::now_ms()`），这样单测能钉住 3 秒边界。
/// **"认不出"也要缓存**：否则一轮轮询一次 readdir，磁盘一慢就白扫。
#[derive(Debug, Default)]
pub struct DetectCache {
    at: i64,
    val: Option<&'static str>,
}

impl DetectCache {
    pub fn new() -> Self {
        DetectCache { at: 0, val: None }
    }

    /// 3 秒内直接返回上次结果，否则跑一次 `detect`
    pub fn get_or<F>(&mut self, now_ms: i64, detect: F) -> Option<&'static str>
    where
        F: FnOnce() -> Option<&'static str>,
    {
        if self.at != 0 && now_ms - self.at < DETECT_CACHE_MS {
            return self.val;
        }
        let v = detect();
        self.at = now_ms;
        self.val = v;
        v
    }

    /// 丢掉缓存（切日志目录 / 进新局时调用）
    pub fn reset(&mut self) {
        self.at = 0;
        self.val = None;
    }
}

/// 配方 / 交换 / 任务需求这些"只有两套"的表用哪个模式查。
///
/// PVPS 归到 regular：赛季角色的制作、交换、任务需求和常规 PVP 一致（数据源就没分）。
/// 别直接拿 `pvps` 去查那些表 —— 查不到 = 整页空白。
pub fn recipe_mode(mode: &str) -> &'static str {
    if mode == "pvps" {
        "regular"
    } else {
        mode_from_token(mode).unwrap_or("regular")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::Cell;

    #[test]
    fn manual_lock_wins_over_logs() {
        // 设置里锁了哪个就用哪个，日志再怎么判都不改
        let r = resolve(&json!({ "gameMode": "regular" }), Some("pve"));
        assert_eq!(r["gameMode"], "regular");
        assert_eq!(r["gameModeSource"], "config");
        // gameModeLogs 仍然如实反映日志判定（设置页要显示证据）
        assert_eq!(r["gameModeLogs"], "pve");

        let r = resolve(&json!({ "gameMode": "pve" }), Some("regular"));
        assert_eq!(r["gameMode"], "pve");
        assert_eq!(r["gameModeSource"], "config");

        let r = resolve(&json!({ "gameMode": "pvps" }), None);
        assert_eq!(r["gameMode"], "pvps");
        assert_eq!(r["gameModeSource"], "config");
        assert_eq!(r["gameModeLogs"], Value::Null);
    }

    #[test]
    fn auto_uses_logs() {
        let r = resolve(&json!({ "gameMode": "auto" }), Some("pvps"));
        assert_eq!(r["gameMode"], "pvps");
        assert_eq!(r["gameModeSource"], "logs");

        // 传原始 token 也认（"Pve" / "PvpSeason"），存进 state 的一定是归一化后的键
        let r = resolve(&json!({ "gameMode": "auto" }), Some("PvpSeason"));
        assert_eq!(r["gameMode"], "pvps");
        assert_eq!(r["gameModeLogs"], "pvps");
    }

    #[test]
    fn auto_without_logs_falls_back_to_default() {
        // 日志读不到 / 认不出 → 默认 PVE、来源 null（渲染层显示"默认"）
        for settings in [json!({ "gameMode": "auto" }), json!({})] {
            let r = resolve(&settings, None);
            assert_eq!(r["gameMode"], "pve");
            assert_eq!(r["gameModeSource"], Value::Null);
            assert_eq!(r["gameModeLogs"], Value::Null);
        }
        // 认不出的 token 同样回退默认，**不沿用上一次判定**
        let r = resolve(&json!({ "gameMode": "auto" }), Some("Banana"));
        assert_eq!(r["gameMode"], "pve");
        assert_eq!(r["gameModeSource"], Value::Null);
    }

    #[test]
    fn dirty_setting_does_not_count_as_lock() {
        // 大小写不对 / 根本不是模式键 → 当成自动（不能算"手动锁定"）
        for bad in ["PVE", "Pvp", "on", ""] {
            let r = resolve(&json!({ "gameMode": bad }), Some("regular"));
            assert_eq!(r["gameMode"], "regular", "gameMode = {bad}");
            assert_eq!(r["gameModeSource"], "logs", "gameMode = {bad}");
        }
    }

    #[test]
    fn session_tokens_normalize() {
        assert_eq!(mode_from_token("Regular"), Some("regular"));
        assert_eq!(mode_from_token("Pve"), Some("pve"));
        assert_eq!(mode_from_token("Pvp"), Some("regular"));
        assert_eq!(mode_from_token("PvpSeason"), Some("pvps"));
        assert_eq!(mode_from_token("PvpSeason1"), Some("pvps"));
        assert_eq!(mode_from_token("Season"), Some("pvps"));
        assert_eq!(mode_from_token("pvps"), Some("pvps"));
        assert_eq!(mode_from_token("PVPS"), Some("pvps"));
        // PVE 赛季：上游没有它的价格数据，退回 pve
        assert_eq!(mode_from_token("PveSeason"), Some("pve"));
        // 带标点/数字也能认（JS 是先小写再剔掉非 a-z）
        assert_eq!(mode_from_token("pvp-season"), Some("pvps"));
        assert_eq!(mode_from_token("Pve_123"), Some("pve"));
        // 认不出
        assert_eq!(mode_from_token(""), None);
        assert_eq!(mode_from_token("auto"), None);
        assert_eq!(mode_from_token("Banana"), None);
        // normalize 是兜底版：认不出给默认 PVE
        assert_eq!(normalize("PvpSeason"), "pvps");
        assert_eq!(normalize("Banana"), DEFAULT_MODE);
    }

    #[test]
    fn gateway_hosts_normalize() {
        assert_eq!(
            mode_from_gateway("https://gw-pve.escapefromtarkov.com/client/x"),
            Some("pve")
        );
        assert_eq!(
            mode_from_gateway("gw-pvp.escapefromtarkov.com"),
            Some("regular")
        );
        assert_eq!(
            mode_from_gateway("https://gw-pvp-season.escapefromtarkov.com/"),
            Some("pvps")
        );
        // 不是 gw-* 子域 / 没有跟随的点 → 认不出
        assert_eq!(mode_from_gateway("https://example.com/gw-pve"), None);
        assert_eq!(mode_from_gateway("gw-pve"), None);
        assert_eq!(mode_from_gateway(""), None);
    }

    #[test]
    fn token_is_primary_and_noise_is_ignored() {
        // 2026-11-12 的 bug：常规 PVP 会话里闪过一次赛季网关，不能整局判成 PVPS。
        // token 说了算 → regular（调用方要保证 host 传的是"主网关"）
        assert_eq!(resolve_signals(Some("Pvp"), Some("gw-pvp.escapefromtarkov.com")), Some("regular"));
        // token 认不出才看网关
        assert_eq!(resolve_signals(None, Some("gw-pve.escapefromtarkov.com")), Some("pve"));
        assert_eq!(resolve_signals(Some(""), Some("gw-pvp-season.escapefromtarkov.com")), Some("pvps"));
        // 都认不出 → None（交给默认，不瞎猜）
        assert_eq!(resolve_signals(None, None), None);
        assert_eq!(resolve_signals(Some("Banana"), Some("example.com")), None);
    }

    #[test]
    fn detect_keeps_raw_evidence_but_season_host_never_decides() {
        let d = detect(Some("Regular"), Some("gw-pvp.escapefromtarkov.com"), Some("gw-pvp-season.escapefromtarkov.com"));
        assert_eq!(d.mode, Some("regular")); // 赛季网关只是证据，不参与判定
        assert_eq!(d.detail()["sessionMode"], "Regular");
        assert_eq!(d.detail()["gateway"], "gw-pvp.escapefromtarkov.com");
        assert_eq!(d.detail()["seasonHost"], "gw-pvp-season.escapefromtarkov.com");

        let patch = d.patch();
        assert_eq!(patch["gameModeLogs"], "regular");
        assert_eq!(patch["gameModeDetail"]["sessionMode"], "Regular");

        // 认不出：mode 为 null，证据照样留着（用户排查"为什么没认出 PVPS"要看它）
        let d = detect(Some("Banana"), None, None);
        assert_eq!(d.mode, None);
        assert_eq!(d.patch()["gameModeLogs"], Value::Null);
        assert_eq!(d.patch()["gameModeDetail"]["sessionMode"], "Banana");
        assert_eq!(d.patch()["gameModeDetail"]["gateway"], "");
    }

    #[test]
    fn resolve_with_logs_includes_detail() {
        let settings = json!({ "gameMode": "auto" });
        let patch = resolve_with_logs(
            &settings,
            &detect(Some("PvpSeason"), Some("gw-pvp.escapefromtarkov.com"), None),
        );
        assert_eq!(patch["gameMode"], "pvps");
        assert_eq!(patch["gameModeSource"], "logs");
        assert_eq!(patch["gameModeLogs"], "pvps");
        assert_eq!(patch["gameModeDetail"]["sessionMode"], "PvpSeason");

        // 手动锁定时 detail 仍然写（设置页要显示日志里的证据）
        let patch = resolve_with_logs(
            &json!({ "gameMode": "pve" }),
            &detect(Some("PvpSeason"), None, None),
        );
        assert_eq!(patch["gameMode"], "pve");
        assert_eq!(patch["gameModeSource"], "config");
        assert_eq!(patch["gameModeDetail"]["sessionMode"], "PvpSeason");
    }

    #[test]
    fn detect_cache_holds_for_three_seconds() {
        let calls = Cell::new(0);
        let mut cache = DetectCache::new();
        let mut run = |now: i64| {
            cache.get_or(now, || {
                calls.set(calls.get() + 1);
                Some("pve")
            })
        };

        assert_eq!(run(1_000), Some("pve"));
        assert_eq!(calls.get(), 1);
        // 3 秒内：命中缓存，不再判定（"认不出"也要缓存）
        assert_eq!(run(2_000), Some("pve"));
        assert_eq!(run(3_999), Some("pve"));
        assert_eq!(calls.get(), 1);
        // 满 3 秒：重新判定
        assert_eq!(run(4_000), Some("pve"));
        assert_eq!(calls.get(), 2);

        // reset 后立刻重判；认不出的结果同样是缓存值
        cache.reset();
        cache.get_or(10_000, || None);
        assert_eq!(cache.get_or(10_001, || Some("pvps")), None);
    }

    #[test]
    fn is_mode_and_recipe_mode() {
        assert!(is_mode("regular"));
        assert!(is_mode("pve"));
        assert!(is_mode("pvps"));
        assert!(!is_mode("auto"));
        assert!(!is_mode("PVE"));

        // 配方/交换/任务需求只有两套：PVPS 走常规那套，别拿 pvps 去查（查不到 = 整页空白）
        assert_eq!(recipe_mode("pvps"), "regular");
        assert_eq!(recipe_mode("regular"), "regular");
        assert_eq!(recipe_mode("pve"), "pve");
        assert_eq!(recipe_mode("Pve"), "pve");
    }
}
