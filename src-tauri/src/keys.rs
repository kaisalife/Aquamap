//! 钥匙数据：`keys:info` / `keys:map-index` / `hideout:facilities`。
//!
//! 数据来源全部是 data 目录下的离线 JSON：
//!   - `maps-dump.json` 每张图 detail.locks：某把钥匙开哪些门/车尾箱（坐标 + 类型）
//!   - `key-locations.json`：eftarkov 的开锁地点（楼层、处数）与换算后的精确点位
//!   - `key-spawns.json`：每局 100% 刷新的固定刷点（带定位按钮）
//!   - `key-locations-fandom.json`：Wiki 的刷新位置文案 + 截图
//!   - `market-dump.json`：藏身处设施等级（设置页下拉框）
//!
//! 和 Electron 版 src/key-usage.js + main.js 的 keyInfo 对齐；区别是这里**不读
//! economy-dump / market-dump 的价格与交换配方**（那两项要 11 MB 解析，且资料库
//! 自己已经在页面上显示了价格），所以 `acquire.traders / flea / barters` 为空。

use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Mutex, OnceLock};

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

fn cache() -> &'static Mutex<HashMap<String, Value>> {
    static C: OnceLock<Mutex<HashMap<String, Value>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 读 JSON（带进程内缓存；文件不存在返回 None）
fn load_json_cached(path: &Path) -> Option<Value> {
    let key = path.to_string_lossy().to_string();
    if let Ok(g) = cache().lock() {
        if let Some(v) = g.get(&key) {
            return Some(v.clone());
        }
    }
    let bytes = std::fs::read(path).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    let text = text.trim_start_matches('\u{feff}');
    let v: Value = serde_json::from_str(text).ok()?;
    if let Ok(mut g) = cache().lock() {
        g.insert(key, v.clone());
    }
    Some(v)
}

fn str_of(v: &Value, key: &str) -> String {
    v.get(key).and_then(|x| x.as_str()).unwrap_or("").to_string()
}

fn lock_type_text(t: &str) -> String {
    match t {
        "door" => "门".to_string(),
        "trunk" => "车尾箱".to_string(),
        "" => "锁".to_string(),
        other => other.to_string(),
    }
}

/// 车尾箱 / 名字点名了别的地图的关联经常是错的（见 Electron 版 key-usage.js 的注释）
fn trust_lock_key(lock_type: &str, key_name: &str, map_key: &str) -> bool {
    static VEHICLE: OnceLock<Regex> = OnceLock::new();
    static SAFE: OnceLock<Regex> = OnceLock::new();
    let vehicle = VEHICLE.get_or_init(|| {
        Regex::new(r"(车钥匙|后备箱|卡车|轿车|货车|越野车|快递车|驾驶室|SMW|Merin)").unwrap()
    });
    let safe = SAFE.get_or_init(|| Regex::new(r"(保险箱|保险柜|储物箱|箱子|行李箱|safe|case|stash)").unwrap());
    let is_trunk = lock_type == "trunk";
    let is_safe = safe.is_match(key_name);
    if !map_key.is_empty() && !(is_trunk && is_safe) {
        const HINTS: &[(&str, &str)] = &[
            ("工厂", "factory"),
            ("海关", "customs"),
            ("森林", "woods"),
            ("立交桥", "interchange"),
            ("街区", "streets-of-tarkov"),
            ("海岸线", "shoreline"),
            ("实验室", "the-lab"),
            ("储备站", "reserve"),
            ("灯塔", "lighthouse"),
            ("中心区", "ground-zero"),
            ("码头", "terminal"),
            ("破冰船", "icebreaker"),
            ("迷宫", "the-labyrinth"),
        ];
        for (word, key) in HINTS {
            if key_name.contains(word) && map_key != *key {
                return false;
            }
        }
    }
    if !is_trunk {
        return true;
    }
    vehicle.is_match(key_name) || is_safe
}

/// 名字里带图名的钥匙只认那张图上的锁（「工厂紧急出口钥匙」被错挂到海关的那条规则）
fn prune_by_key_name(entries: Vec<Value>) -> Vec<Value> {
    if entries.is_empty() {
        return entries;
    }
    let name = str_of(&entries[0], "keyName");
    if name.is_empty() {
        return entries;
    }
    const WORDS: &[&str] = &[
        "海关", "工厂", "立交桥", "海岸线", "森林", "储备站", "实验室", "街区", "中心区",
        "灯塔", "码头", "破冰船", "迷宫",
    ];
    let words: Vec<&str> = WORDS.iter().copied().filter(|w| name.contains(w)).collect();
    if words.is_empty() {
        return entries;
    }
    let keep: Vec<Value> = entries
        .iter()
        .filter(|e| {
            let map_name = str_of(e, "mapName");
            words.iter().any(|w| map_name.contains(w))
        })
        .cloned()
        .collect();
    if keep.is_empty() {
        entries
    } else {
        keep
    }
}

// ---------------------------------------------------------------------------
// 使用位置索引
// ---------------------------------------------------------------------------

/// keyId -> 使用位置列表（等价于 buildUsageIndex）
pub fn build_usage_index(maps: &[Value]) -> HashMap<String, Vec<Value>> {
    let mut idx: HashMap<String, Vec<Value>> = HashMap::new();
    for m in maps {
        let Some(detail) = m.get("detail").filter(|d| d.is_object()) else {
            continue;
        };
        let map_id = detail
            .get("id")
            .and_then(|v| v.as_str())
            .or_else(|| m.get("id").and_then(|v| v.as_str()))
            .unwrap_or("")
            .to_string();
        let map_name = detail
            .get("name")
            .and_then(|v| v.as_str())
            .or_else(|| m.get("name").and_then(|v| v.as_str()))
            .unwrap_or("")
            .to_string();
        let map_key = str_of(detail, "key");
        let Some(locks) = detail.get("locks").and_then(|v| v.as_array()) else {
            continue;
        };
        for lock in locks {
            let Some(key) = lock.get("key") else { continue };
            let key_id = str_of(key, "id");
            if key_id.is_empty() {
                continue;
            }
            let lock_type = str_of(lock, "lockType");
            let key_name = str_of(key, "name");
            if !trust_lock_key(&lock_type, &key_name, &map_key) {
                continue;
            }
            let pos = lock.get("position").unwrap_or(&Value::Null);
            let entry = json!({
                "mapId": map_id,
                "mapName": map_name,
                "lockType": lock_type,
                "lockTypeText": lock_type_text(&lock_type),
                "x": pos.get("x").cloned().unwrap_or(Value::Null),
                "z": pos.get("z").cloned().unwrap_or(Value::Null),
                "needsPower": lock.get("needsPower").and_then(|v| v.as_bool()).unwrap_or(false),
                "keyName": key_name,
            });
            idx.entry(key_id).or_default().push(entry);
        }
    }
    for (_, arr) in idx.iter_mut() {
        let pruned = prune_by_key_name(std::mem::take(arr));
        let mut v = pruned;
        v.sort_by(|a, b| {
            str_of(a, "mapName")
                .cmp(&str_of(b, "mapName"))
                .then_with(|| str_of(a, "lockType").cmp(&str_of(b, "lockType")))
                .then_with(|| {
                    let ax = a.get("x").and_then(|x| x.as_f64()).unwrap_or(0.0);
                    let bx = b.get("x").and_then(|x| x.as_f64()).unwrap_or(0.0);
                    ax.partial_cmp(&bx).unwrap_or(std::cmp::Ordering::Equal)
                })
                .then_with(|| {
                    let az = a.get("z").and_then(|x| x.as_f64()).unwrap_or(0.0);
                    let bz = b.get("z").and_then(|x| x.as_f64()).unwrap_or(0.0);
                    az.partial_cmp(&bz).unwrap_or(std::cmp::Ordering::Equal)
                })
        });
        *arr = v;
    }
    idx
}

fn group_by_map(usage: &[Value]) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    let mut counts: Vec<usize> = Vec::new();
    let mut locks: Vec<Vec<Value>> = Vec::new();
    for u in usage {
        let map_id = str_of(u, "mapId");
        let slot = *index.entry(map_id.clone()).or_insert_with(|| {
            out.push(json!({
                "mapId": map_id,
                "mapName": str_of(u, "mapName"),
                "count": 0,
                "locks": [],
            }));
            counts.push(0);
            locks.push(Vec::new());
            out.len() - 1
        });
        counts[slot] += 1;
        locks[slot].push(u.clone());
    }
    for (i, item) in out.iter_mut().enumerate() {
        item["count"] = json!(counts[i]);
        item["locks"] = Value::Array(locks[i].clone());
    }
    out
}

fn map_names_by_key(idx: &HashMap<String, Vec<Value>>) -> Value {
    let mut out = Map::new();
    for (key_id, list) in idx {
        let mut names: Vec<String> = Vec::new();
        for u in list {
            let n = str_of(u, "mapName");
            if !n.is_empty() && !names.contains(&n) {
                names.push(n);
            }
        }
        out.insert(key_id.clone(), json!(names));
    }
    Value::Object(out)
}

/// `keys:map-index`：keyId -> 用到它的地图名（资料库搜索"海岸线"能列出海岸线的钥匙）
pub fn map_index(maps: &[Value]) -> Value {
    map_names_by_key(&build_usage_index(maps))
}

// ---------------------------------------------------------------------------
// 藏身处设施（设置页「藏身处设施等级」）
// ---------------------------------------------------------------------------

const HIDEOUT_NAMES: &[(&str, &str)] = &[
    ("stash", "仓库"),
    ("security", "安保"),
    ("illumination", "照明"),
    ("shooting-range", "靶场"),
    ("heating", "供暖"),
    ("vents", "通风"),
    ("nutrition-unit", "营养部"),
    ("lavatory", "卫生间"),
    ("rest-space", "休息区"),
    ("medstation", "医疗站"),
    ("generator", "发电机"),
    ("workbench", "工作台"),
    ("water-collector", "集水器"),
    ("intelligence-center", "情报中心"),
    ("defective-wall", "易碎墙"),
    ("gym", "健身区"),
    ("bitcoin-farm", "比特币矿场"),
    ("booze-generator", "酿酒处"),
    ("library", "图书馆"),
    ("solar-power", "太阳能"),
    ("weapon-rack", "武器架"),
    ("gear-rack", "装备架"),
    ("hall-of-fame", "荣耀展柜"),
    ("air-filtering-unit", "空气过滤单元"),
    ("scav-case", "Scav宝箱"),
    ("cultist-circle", "仪式圈"),
];

fn hideout_name(normalized: &str) -> String {
    HIDEOUT_NAMES
        .iter()
        .find(|(k, _)| *k == normalized)
        .map(|(_, v)| v.to_string())
        .unwrap_or_else(|| normalized.to_string())
}

pub fn hideout_facilities(data_root: &Path) -> Value {
    let Some(mkt) = load_json_cached(&data_root.join("market-dump.json")) else {
        return json!([]);
    };
    let modules = mkt
        .get("hideout")
        .and_then(|h| h.get("modules"))
        .and_then(|m| m.as_array())
        .cloned()
        .unwrap_or_default();
    let mut out: Vec<Value> = Vec::new();
    for m in modules {
        let key = str_of(&m, "normalizedName");
        let max_level = m
            .get("levels")
            .and_then(|l| l.as_array())
            .map(|levels| {
                levels
                    .iter()
                    .filter_map(|lv| lv.get("level").and_then(|v| v.as_i64()))
                    .max()
                    .unwrap_or(0)
            })
            .unwrap_or(0);
        if key.is_empty() || max_level <= 0 {
            continue;
        }
        out.push(json!({
            "key": key,
            "name": hideout_name(&key),
            "maxLevel": max_level,
        }));
    }
    Value::Array(out)
}

// ---------------------------------------------------------------------------
// 钥匙详情
// ---------------------------------------------------------------------------

/// 主进程里人工补的两条「从哪拿」（与 src/key-usage.js 一致）
fn acquire_note(id: &str) -> Option<&'static str> {
    match id {
        "63a39e1d234195315d4020bd" => Some("固定刷新在吧台桌上"),
        "593962ca86f774068014d9af" => Some("固定刷新在死去的 Scav 身上"),
        _ => None,
    }
}

fn acquire_spots(id: &str) -> Value {
    if id == "593962ca86f774068014d9af" {
        json!([{ "mapId": "56f40101d2720b2a4d8b45d6", "x": 27.6, "y": 1.1, "z": -110.0, "label": "死去 Scav 身上" }])
    } else {
        json!([])
    }
}

/// 地图 key（customs/woods…）-> {id, name}
fn maps_by_key(maps: &[Value]) -> HashMap<String, (String, String)> {
    let mut out = HashMap::new();
    for m in maps {
        let Some(d) = m.get("detail").filter(|d| d.is_object()) else {
            continue;
        };
        let key = str_of(d, "key");
        let id = str_of(d, "id");
        if key.is_empty() || id.is_empty() {
            continue;
        }
        let name = d
            .get("name")
            .and_then(|v| v.as_str())
            .or_else(|| m.get("name").and_then(|v| v.as_str()))
            .unwrap_or("")
            .to_string();
        out.entry(key).or_insert((id, name));
    }
    out
}

/// 楼层号 -> 底图层名（破冰船那种图才有），认不出就返回空
fn floor_layer_names(data_root: &Path, maps: &[Value], map_id: &str, floors: &[Value]) -> Vec<String> {
    if floors.is_empty() {
        return Vec::new();
    }
    let Some(table) = load_json_cached(&data_root.join("boss-area-floors.json")) else {
        return Vec::new();
    };
    let map_key = maps
        .iter()
        .filter_map(|m| m.get("detail"))
        .find(|d| d.get("id").and_then(|v| v.as_str()) == Some(map_id))
        .map(|d| str_of(d, "key"))
        .unwrap_or_default();
    let Some(per_map) = table.get(&map_key).and_then(|v| v.as_object()) else {
        return Vec::new();
    };
    floors
        .iter()
        .filter_map(|f| {
            let raw = f.as_str().unwrap_or("").trim_end_matches("层").trim().to_string();
            per_map.get(&raw).and_then(|v| v.as_str()).map(|s| s.to_string())
        })
        .collect()
}

// ---------------------------------------------------------------------------
// 经济/交换索引（只保留 keyInfo 用得到的字段，避免把 11 MB 原树常驻）
// ---------------------------------------------------------------------------

struct Economy {
    names: HashMap<String, String>,
    traders: HashMap<String, String>,
    /// id -> { regular|pve|pvps: { last, avg, buy:[{t,p}] } }
    prices: HashMap<String, Value>,
}

fn economy_cell() -> &'static Mutex<Option<Economy>> {
    static CELL: OnceLock<Mutex<Option<Economy>>> = OnceLock::new();
    CELL.get_or_init(|| Mutex::new(None))
}

fn build_economy(root: &Value) -> Economy {
    let mut names = HashMap::new();
    let mut prices = HashMap::new();
    if let Some(items) = root.get("items").and_then(|v| v.as_array()) {
        for it in items {
            let id = str_of(it, "id");
            if id.is_empty() {
                continue;
            }
            names.insert(id.clone(), str_of(it, "name"));
            let Some(p) = it.get("p").and_then(|v| v.as_object()) else {
                continue;
            };
            let mut modes = Map::new();
            for mode in ["regular", "pve", "pvps"] {
                let Some(m) = p.get(mode).and_then(|v| v.as_object()) else {
                    continue;
                };
                let buy: Vec<Value> = m
                    .get("buy")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter(|b| b.get("p").map(|x| x.is_number()).unwrap_or(false))
                            .map(|b| json!({ "t": b.get("t").cloned().unwrap_or(Value::Null), "p": b["p"] }))
                            .collect()
                    })
                    .unwrap_or_default();
                modes.insert(
                    mode.to_string(),
                    json!({
                        "last": m.get("last").cloned().unwrap_or(Value::Null),
                        "avg": m.get("avg").cloned().unwrap_or(Value::Null),
                        "buy": buy,
                    }),
                );
            }
            prices.insert(id, Value::Object(modes));
        }
    }
    let mut traders = HashMap::new();
    if let Some(t) = root.get("traders").and_then(|v| v.as_object()) {
        for (id, v) in t {
            traders.insert(id.clone(), str_of(v, "name"));
        }
    }
    Economy {
        names,
        traders,
        prices,
    }
}

fn ensure_economy(data_root: &Path) -> &'static Mutex<Option<Economy>> {
    let cell = economy_cell();
    let need = cell.lock().map(|g| g.is_none()).unwrap_or(false);
    if need {
        let built = load_json_cached(&data_root.join("economy-dump.json")).map(|v| build_economy(&v));
        if let Ok(mut g) = cell.lock() {
            *g = built;
        }
    }
    cell
}

/// OCR 查价：按名称找物品（忽略大小写/空格/连字符），返回该模式下的价格。
/// 只读经济索引，不碰 barter/需求 —— 浮窗先给价格，需求后续再补。
pub fn find_item(data_root: &Path, query: &str, mode: &str) -> Option<Value> {
    let norm = |s: &str| -> String {
        s.chars()
            .filter(|c| c.is_alphanumeric())
            .flat_map(|c| c.to_lowercase())
            .collect()
    };
    let q = norm(query);
    if q.is_empty() {
        return None;
    }
    let econ = ensure_economy(data_root);
    let g = econ.lock().ok()?;
    let e = g.as_ref()?;
    let (id, name) = e
        .names
        .iter()
        .find(|(_, n)| norm(n) == q)
        .map(|(k, v)| (k.clone(), v.clone()))
        .or_else(|| {
            // OCR 常只认到短名（AK-74N），而数据里是 "Kalashnikov AK-74N 5.45x39 assault rifle"：
            // 退化成"包含"匹配，取名字最短的那个（最短 = 最贴近识别文本）
            if q.len() < 3 {
                return None;
            }
            e.names
                .iter()
                .filter(|(_, n)| norm(n).contains(&q))
                .min_by_key(|(_, n)| n.chars().count())
                .map(|(k, v)| (k.clone(), v.clone()))
        })?;
    let prices = e.prices.get(&id);
    let mode = if prices.and_then(|p| p.get(mode)).is_some() {
        mode
    } else {
        "regular"
    };
    let pm = prices.and_then(|p| p.get(mode));
    let avg24 = pm.and_then(|m| m.get("avg")).cloned().unwrap_or(Value::Null);
    let last = pm.and_then(|m| m.get("last")).cloned().unwrap_or(Value::Null);
    let buy: Vec<Value> = pm
        .and_then(|m| m.get("buy"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|b| {
                    json!({
                        "name": b.get("t").and_then(|t| t.as_str())
                            .and_then(|t| e.traders.get(t)).cloned()
                            .unwrap_or_default(),
                        "price": b.get("p").cloned().unwrap_or(Value::Null),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Some(json!({
        "id": id,
        "name": name,
        "mode": mode,
        "avg24": avg24,
        "flea": last,
        "buy": buy,
    }))
}

struct Barter {
    mode: String,
    trader: String,
    level: i64,
    task_unlock: Option<String>,
    require: Vec<(String, i64)>,
}

fn barter_cell() -> &'static Mutex<Option<HashMap<String, Vec<Barter>>>> {
    static CELL: OnceLock<Mutex<Option<HashMap<String, Vec<Barter>>>>> = OnceLock::new();
    CELL.get_or_init(|| Mutex::new(None))
}

fn build_barters(root: &Value) -> HashMap<String, Vec<Barter>> {
    let mut out: HashMap<String, Vec<Barter>> = HashMap::new();
    for b in root.get("barters").and_then(|v| v.as_array()).cloned().unwrap_or_default() {
        let mode = str_of(&b, "mode");
        let trader = str_of(&b, "trader");
        let level = b.get("level").and_then(|v| v.as_i64()).unwrap_or(0);
        let task_unlock = b.get("taskUnlock").and_then(|v| v.as_str()).map(|s| s.to_string());
        let require: Vec<(String, i64)> = b
            .get("require")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|r| {
                        let item = r.get("item")?.as_str()?.to_string();
                        Some((item, r.get("count").and_then(|c| c.as_i64()).unwrap_or(0)))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let rewards: Vec<String> = b
            .get("reward")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|r| r.get("item").and_then(|v| v.as_str()).map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        for reward in rewards {
            out.entry(reward).or_default().push(Barter {
                mode: if mode.is_empty() { "regular".into() } else { mode.clone() },
                trader: trader.clone(),
                level,
                task_unlock: task_unlock.clone(),
                require: require.clone(),
            });
        }
    }
    out
}

fn ensure_barters(data_root: &Path) -> &'static Mutex<Option<HashMap<String, Vec<Barter>>>> {
    let cell = barter_cell();
    let need = cell.lock().map(|g| g.is_none()).unwrap_or(false);
    if need {
        let built = load_json_cached(&data_root.join("market-dump.json")).map(|v| build_barters(&v));
        if let Ok(mut g) = cell.lock() {
            *g = built;
        }
    }
    cell
}

/// 价格 dump 换新了（`data:refresh` 成功）：按旧价建好的内存索引全部作废，下次用到时重建
pub fn invalidate_economy() {
    if let Ok(mut g) = economy_cell().lock() {
        *g = None;
    }
    if let Ok(mut g) = barter_cell().lock() {
        *g = None;
    }
    if let Ok(mut g) = cache().lock() {
        g.clear();
    }
}

/// PVPS 没有独立的交换配方，走 regular（和原项目 recipeMode 一致）
fn recipe_mode(mode: &str) -> &'static str {
    if mode == "pve" {
        "pve"
    } else {
        "regular"
    }
}

fn trader_name(econ: &Economy, id: &str) -> String {
    econ.traders
        .get(id)
        .cloned()
        .unwrap_or_else(|| "商人".to_string())
}

/// 获取方式：商人出售 / 跳蚤价（last 优先，其次 avg）/ 交换配方
fn acquire_for(
    data_root: &Path,
    id: &str,
    mode: &str,
) -> (Option<String>, Vec<Value>, Option<f64>, Option<f64>, Vec<Value>) {
    let econ_cell = ensure_economy(data_root);
    let guard = econ_cell.lock().ok();
    let econ = guard.as_ref().and_then(|g| g.as_ref());
    let mut name = None;
    let mut traders: Vec<Value> = Vec::new();
    let mut flea = None;
    let mut avg24 = None;

    if let Some(e) = econ {
        name = e.names.get(id).cloned();
        if let Some(modes) = e.prices.get(id) {
            let use_mode = if mode.is_empty() { "regular" } else { mode };
            let p = modes.get(use_mode).or_else(|| modes.get("regular"));
            if let Some(p) = p {
                flea = p.get("last").and_then(|v| v.as_f64())
                    .or_else(|| p.get("avg").and_then(|v| v.as_f64()));
                avg24 = p.get("avg").and_then(|v| v.as_f64());
                if let Some(buy) = p.get("buy").and_then(|v| v.as_array()) {
                    for b in buy {
                        let t = b.get("t").and_then(|v| v.as_str()).unwrap_or("");
                        let price = b.get("p").and_then(|v| v.as_f64()).unwrap_or(0.0);
                        traders.push(json!({
                            "name": trader_name(e, t),
                            "p": price,
                        }));
                    }
                    traders.sort_by(|a, b| {
                        let ap = a.get("p").and_then(|v| v.as_f64()).unwrap_or(0.0);
                        let bp = b.get("p").and_then(|v| v.as_f64()).unwrap_or(0.0);
                        ap.partial_cmp(&bp).unwrap_or(std::cmp::Ordering::Equal)
                    });
                }
            }
        }
    }

    let mut barters: Vec<Value> = Vec::new();
    let barter_guard = ensure_barters(data_root).lock().ok();
    if let (Some(index), Some(e)) = (barter_guard.as_ref().and_then(|g| g.as_ref()), econ) {
        let rm = recipe_mode(mode);
        if let Some(list) = index.get(id) {
            for b in list.iter().filter(|b| b.mode == rm).take(4) {
                let require: Vec<Value> = b
                    .require
                    .iter()
                    .map(|(item, count)| {
                        json!({
                            "name": e.names.get(item).cloned().unwrap_or_else(|| item.clone()),
                            "count": count,
                        })
                    })
                    .collect();
                barters.push(json!({
                    "trader": e.traders.get(&b.trader).cloned().unwrap_or_else(|| b.trader.clone()),
                    "level": b.level,
                    "taskUnlock": b.task_unlock.as_ref().and_then(|t| e.names.get(t).cloned()),
                    "require": require,
                }));
            }
        }
    }

    (name, traders, flea, avg24, barters)
}

/// 任务需求（requirements-dump：modes[mode][itemId] -> 任务行/数组）
pub fn task_needs(data_root: &Path, settings: &Value, mode: &str, id: &str) -> Vec<Value> {
    let Some(doc) = load_json_cached(&data_root.join("requirements-dump.json")) else {
        return Vec::new();
    };
    let table_mode = if mode == "pve" { "pve" } else { "regular" };
    let Some(table) = doc.pointer(&format!("/modes/{table_mode}")) else {
        return Vec::new();
    };
    let Some(entry) = table.get(id) else {
        return Vec::new();
    };
    let rows: Vec<Value> = match entry {
        Value::Array(arr) => arr.clone(),
        Value::Object(_) => vec![entry.clone()],
        _ => Vec::new(),
    };
    let done: Vec<String> = settings
        .pointer(&format!("/quests/byMode/{mode}/done"))
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default();
    rows.into_iter()
        .filter(|r| {
            let name = str_of(r, "name");
            !done.contains(&name)
        })
        .map(|r| {
            json!({
                "trader": str_of(&r, "traderName"),
                "name": str_of(&r, "name"),
                "count": r.get("count").and_then(|v| v.as_i64()).unwrap_or(0),
                "fir": r.get("foundInRaid").and_then(|v| v.as_bool()).unwrap_or(false),
            })
        })
        .collect()
}

/// 藏身处需求：只列"还没建到"的等级（按模式各有一份进度）
pub fn hideout_needs(data_root: &Path, settings: &Value, mode: &str, id: &str) -> Vec<Value> {
    let Some(mkt) = load_json_cached(&data_root.join("market-dump.json")) else {
        return Vec::new();
    };
    let modules = mkt
        .get("hideout")
        .and_then(|h| h.get("modules"))
        .and_then(|m| m.as_array())
        .cloned()
        .unwrap_or_default();
    let built = |module_key: &str| -> i64 {
        settings
            .pointer(&format!("/hideoutLevelsByMode/{mode}/{module_key}"))
            .and_then(|v| v.as_i64())
            .unwrap_or(0)
    };
    let mut out: Vec<Value> = Vec::new();
    for m in modules {
        let module_key = str_of(&m, "normalizedName");
        if module_key.is_empty() {
            continue;
        }
        let cur = built(&module_key);
        for lv in m.get("levels").and_then(|v| v.as_array()).cloned().unwrap_or_default() {
            let level = lv.get("level").and_then(|v| v.as_i64()).unwrap_or(0);
            if level == 0 || level <= cur {
                continue;
            }
            for r in lv
                .get("requirements")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default()
            {
                if str_of(&r, "item") != id {
                    continue;
                }
                out.push(json!({
                    "module": hideout_name(&module_key),
                    "level": level,
                    "count": r.get("count").and_then(|v| v.as_i64()).unwrap_or(0),
                    "fir": r.get("fir").and_then(|v| v.as_bool()).unwrap_or(false),
                }));
            }
        }
    }
    out
}

/// 剧情需求（用户 2026-12-08）：只收"三种货币"和"必须战局内带出（FIR）"的剧情物品。
///
/// 数据：`storylines.json` 的"剧情 -> 步骤 -> items"，FIR 标记来自 `collection-needs.json`；
/// 已勾完成的步骤（`settings.story.byMode[mode].checked`，元素是 `storyId:objId`）不再提示。
/// 其它剧情物品（文件、录音带、钥匙…）一律跳过 —— 浮窗很小，它们挤掉价格区没有意义。
pub fn storyline_needs(data_root: &Path, settings: &Value, mode: &str, id: &str) -> Vec<Value> {
    let Some(doc) = load_json_cached(&data_root.join("storylines.json")) else {
        return Vec::new();
    };
    let Some(col) = load_json_cached(&data_root.join("collection-needs.json")) else {
        return Vec::new();
    };
    let mut fir_ids: Vec<String> = Vec::new();
    if let Some(items) = col.get("items").and_then(|v| v.as_object()) {
        for (k, v) in items {
            if v.get("fir").and_then(|x| x.as_bool()).unwrap_or(false) {
                fir_ids.push(k.clone());
            }
        }
    }
    let currency = |x: &str| {
        matches!(
            x,
            "5449016a4bdc2d6f028b456f" | "5696686a4bdc2da3298b456a" | "569668774bdc2da2298b4568"
        )
    };
    let done: Vec<String> = settings
        .pointer(&format!("/story/byMode/{mode}/checked"))
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let mut out: Vec<Value> = Vec::new();
    for sl in doc
        .get("storylines")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
    {
        let story_id = str_of(&sl, "id");
        let story = {
            let n = str_of(&sl, "name");
            if n.is_empty() { "剧情".to_string() } else { n }
        };
        for st in sl
            .get("steps")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default()
        {
            let obj_id = str_of(&st, "objId");
            if obj_id.is_empty() || done.iter().any(|d| *d == format!("{story_id}:{obj_id}")) {
                continue;
            }
            let step = st.get("index").and_then(|v| v.as_i64()).unwrap_or(0);
            for it in st
                .get("items")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default()
            {
                if str_of(&it, "id") != id {
                    continue;
                }
                let count = it.get("count").and_then(|v| v.as_i64()).unwrap_or(0);
                // 数量 0 的条目在 dump 里是"三选一交现金"，写「×0」比不写更误导
                if count <= 0 {
                    continue;
                }
                let fir = fir_ids.iter().any(|f| *f == id);
                if !fir && !currency(id) {
                    continue;
                }
                out.push(json!({
                    "story": story,
                    "step": step,
                    "count": count,
                    "fir": fir,
                }));
            }
        }
    }
    out.sort_by(|a, b| {
        let ca = a.get("count").and_then(|v| v.as_i64()).unwrap_or(0);
        let cb = b.get("count").and_then(|v| v.as_i64()).unwrap_or(0);
        cb.cmp(&ca)
    });
    out
}

/// 把三类需求压成浮窗要的展示结构（行文案由渲染层拼，这里只给字段）
///
/// `rows` 不截断：用户 2026-12-07 明确要求「不要显示还有 x 处，直接全部显示」，
/// 单件物品最多 25 条藏身处需求，截断等于让玩家自己数。
pub fn summarize_needs(tasks: &[Value], hideout: &[Value], storyline: &[Value]) -> Value {
    let mut rows: Vec<Value> = Vec::new();
    let mut fir_tasks = 0;
    let mut fir_hideout = 0;
    let mut fir_story = 0;
    for t in tasks {
        let fir = t.get("fir").and_then(|v| v.as_bool()).unwrap_or(false);
        if fir {
            fir_tasks += 1;
        }
        rows.push(json!({
            "kind": "task",
            "text": format!(
                "{} ×{}",
                t.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                t.get("count").and_then(|v| v.as_i64()).unwrap_or(0)
            ),
            "fir": fir,
        }));
    }
    for h in hideout {
        let fir = h.get("fir").and_then(|v| v.as_bool()).unwrap_or(false);
        if fir {
            fir_hideout += 1;
        }
        rows.push(json!({
            "kind": "hideout",
            "text": format!(
                "{} Lv{} ×{}",
                h.get("module").and_then(|v| v.as_str()).unwrap_or("藏身处"),
                h.get("level").and_then(|v| v.as_i64()).unwrap_or(0),
                h.get("count").and_then(|v| v.as_i64()).unwrap_or(0)
            ),
            "fir": fir,
        }));
    }
    for s in storyline {
        let fir = s.get("fir").and_then(|v| v.as_bool()).unwrap_or(false);
        if fir {
            fir_story += 1;
        }
        rows.push(json!({
            "kind": "storyline",
            "text": format!(
                "{} · 第{}步 ×{}",
                s.get("story").and_then(|v| v.as_str()).unwrap_or("剧情"),
                s.get("step").and_then(|v| v.as_i64()).unwrap_or(1),
                s.get("count").and_then(|v| v.as_i64()).unwrap_or(0)
            ),
            "fir": fir,
        }));
    }
    json!({
        "rows": rows,
        "fir": {
            "tasks": fir_tasks,
            "hideout": fir_hideout,
            "storyline": fir_story,
            "total": fir_tasks + fir_hideout + fir_story,
        },
    })
}

/// 自检用：在这批钥匙 id 里统计"有商人出售价"和"有交换配方"的数量，
/// 并给出一把有商人价的钥匙作为样例
pub fn acquire_stats(data_root: &Path, ids: &[String]) -> (usize, usize, Option<String>) {
    let econ_cell = ensure_economy(data_root);
    let guard = econ_cell.lock().ok();
    let Some(e) = guard.as_ref().and_then(|g| g.as_ref()) else {
        return (0, 0, None);
    };
    let mut with_buy = 0;
    let mut example: Option<String> = None;
    for id in ids {
        let Some(modes) = e.prices.get(id) else { continue };
        let has_buy = ["regular", "pve", "pvps"].iter().any(|m| {
            modes
                .get(*m)
                .and_then(|p| p.get("buy"))
                .and_then(|b| b.as_array())
                .map(|a| !a.is_empty())
                .unwrap_or(false)
        });
        if has_buy {
            with_buy += 1;
            if example.is_none() {
                example = Some(id.clone());
            }
        }
    }
    let mut with_barter = 0;
    let barter_guard = ensure_barters(data_root).lock().ok();
    if let Some(index) = barter_guard.as_ref().and_then(|g| g.as_ref()) {
        for id in ids {
            if index.get(id).map(|v| !v.is_empty()).unwrap_or(false) {
                with_barter += 1;
            }
        }
    }
    (with_buy, with_barter, example)
}

/// `keys:info`：使用位置 + 获取方式（固定刷点 / Wiki 文案 / 商人价 / 交换）+ 任务/藏身处需求
pub fn key_info(data_root: &Path, maps: &[Value], id: &str, mode: &str, settings: &Value) -> Value {
    let idx = build_usage_index(maps);
    let usage = idx.get(id).cloned().unwrap_or_default();
    let groups = group_by_map(&usage);

    let loc_doc = load_json_cached(&data_root.join("key-locations.json"));
    let entry = loc_doc
        .as_ref()
        .and_then(|v| v.get("keys"))
        .and_then(|v| v.get(id))
        .cloned()
        .unwrap_or(Value::Null);

    let mut locations: Vec<Value> = Vec::new();
    for l in entry
        .get("locations")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
    {
        let floors = l.get("floors").cloned().unwrap_or(json!([]));
        let floor_arr = floors.as_array().cloned().unwrap_or_default();
        let map_id = str_of(&l, "mapId");
        let mut item = l.clone();
        item["floorLayers"] = json!(floor_layer_names(data_root, maps, &map_id, &floor_arr));
        locations.push(item);
    }
    let mut spawn_locations: Vec<Value> = Vec::new();
    for l in entry
        .get("spawns")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
    {
        let floors = l.get("floors").cloned().unwrap_or(json!([]));
        let floor_arr = floors.as_array().cloned().unwrap_or_default();
        let map_id = str_of(&l, "mapId");
        let mut item = l.clone();
        item["floorLayers"] = json!(floor_layer_names(data_root, maps, &map_id, &floor_arr));
        spawn_locations.push(item);
    }

    // 散落点位：有精确 points 就按图归并，没有就空（不猜）
    let mut spawns: Vec<Value> = Vec::new();
    if let Some(points) = entry.get("points").and_then(|v| v.as_array()) {
        let mut order: Vec<String> = Vec::new();
        let mut by_map: HashMap<String, (String, Vec<Value>)> = HashMap::new();
        for p in points {
            let map_id = str_of(p, "mapId");
            if map_id.is_empty() {
                continue;
            }
            if !by_map.contains_key(&map_id) {
                order.push(map_id.clone());
                by_map.insert(map_id.clone(), (str_of(p, "map"), Vec::new()));
            }
            if let Some((_, pts)) = by_map.get_mut(&map_id) {
                pts.push(json!({
                    "x": p.get("x").cloned().unwrap_or(Value::Null),
                    "z": p.get("z").cloned().unwrap_or(Value::Null),
                    "floor": p.get("floor").cloned().unwrap_or(Value::Null),
                }));
            }
        }
        for map_id in order {
            let (map_name, pts) = by_map.remove(&map_id).unwrap_or_default();
            spawns.push(json!({ "mapId": map_id, "map": map_name, "points": pts }));
        }
    }

    // 固定刷点（key-spawns.json）
    let by_key = maps_by_key(maps);
    let mut fixed: Vec<Value> = Vec::new();
    if let Some(ks) = load_json_cached(&data_root.join("key-spawns.json")) {
        if let Some(rows) = ks.get("maps").and_then(|v| v.as_object()) {
            for (map_key, list) in rows {
                let map = by_key.get(map_key).cloned();
                for r in list.as_array().cloned().unwrap_or_default() {
                    if str_of(&r, "keyId") != id {
                        continue;
                    }
                    if !r.get("x").map(|v| v.is_number()).unwrap_or(false)
                        || !r.get("z").map(|v| v.is_number()).unwrap_or(false)
                    {
                        continue;
                    }
                    fixed.push(json!({
                        "mapId": map.as_ref().map(|m| m.0.clone()),
                        "map": map.as_ref().map(|m| m.1.clone()).unwrap_or_else(|| map_key.clone()),
                        "floor": r.get("floor").cloned().unwrap_or(Value::Null),
                        "floorLayer": r.get("floorLayer").cloned().unwrap_or(Value::Null),
                        "x": r.get("x").cloned().unwrap_or(Value::Null),
                        "z": r.get("z").cloned().unwrap_or(Value::Null),
                        "title": r.get("title").cloned().unwrap_or(json!("")),
                        "desc": r.get("desc").cloned().unwrap_or(json!("")),
                    }));
                }
            }
        }
    }

    // Wiki 刷新位置 / 截图
    let fandom = load_json_cached(&data_root.join("key-locations-fandom.json"))
        .and_then(|v| v.get("keys").and_then(|k| k.get(id)).cloned())
        .unwrap_or(Value::Null);

    let name = entry
        .get("name")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .or_else(|| {
            fandom
                .get("en")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
        })
        .unwrap_or_default();

    // 获取方式：经济和交换索引按需构建（第一次打开钥匙详情才会读 11 MB）
    let (econ_name, acquire_traders, flea, avg24, barters) = acquire_for(data_root, id, mode);
    let name = econ_name.filter(|s| !s.is_empty()).unwrap_or(name);

    json!({
        "mode": mode,
        "name": name,
        "usage": usage,
        "groups": groups,
        "locations": locations,
        "spawnLocations": spawn_locations,
        "spawns": spawns,
        "lootChance": false,
        "chanceSpots": [],
        "fixedSpawns": fixed,
        "acquire": {
            "traders": acquire_traders,
            "flea": flea,
            "avg24": avg24,
            "barters": barters,
            "note": acquire_note(id),
            "spots": acquire_spots(id),
        },
        "tasks": task_needs(data_root, settings, mode, id),
        "hideout": hideout_needs(data_root, settings, mode, id),
        "fandom": fandom,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn maps_fixture() -> Value {
        json!([
            { "id": "m1", "name": "海关", "detail": {
                "id": "m1", "key": "customs", "name": "海关",
                "locks": [
                    { "lockType": "door", "position": { "x": 10.0, "y": 0.0, "z": 20.0 },
                      "key": { "id": "k1", "name": "海关办公室钥匙" } },
                    { "lockType": "trunk", "position": { "x": 1.0, "z": 2.0 },
                      "key": { "id": "k2", "name": "工厂紧急出口钥匙" } }
                ] } }
        ])
    }

    #[test]
    fn door_locks_are_indexed_but_mistagged_trunk_is_dropped() {
        let fixture = maps_fixture();
        let idx = build_usage_index(fixture.as_array().unwrap());
        assert_eq!(idx.get("k1").map(|v| v.len()), Some(1));
        // 「工厂紧急出口钥匙」不是车辆钥匙，却挂在海关的 trunk 上 -> 不可信
        assert!(idx.get("k2").is_none());
    }

    #[test]
    fn map_index_groups_names() {
        let fixture = maps_fixture();
        let v = map_index(fixture.as_array().unwrap());
        assert_eq!(v["k1"][0], "海关");
    }

    #[test]
    fn hideout_name_falls_back_to_key() {
        assert_eq!(hideout_name("medstation"), "医疗站");
        assert_eq!(hideout_name("unknown-thing"), "unknown-thing");
    }
}
