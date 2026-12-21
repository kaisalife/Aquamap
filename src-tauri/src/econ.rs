//! 跳蚤价 / 商人价刷新（对应 Electron 版 `tools/fetch-economy.js` + `tools/fetch-market.js`）。
//!
//! 上游：`https://json.tarkov.dev/{regular,pve,pvp-season}/{items,items_zh,items_en,traders,traders_zh}`
//! 与 `{regular,pve}/{barters,crafts,hideout,traders}`。
//!
//! 产出（写回数据目录，`app://data/...` 直接能读到）：
//!   - `economy-dump.json`：{ fetchedAt, modes, traders, categories, items[], keys[], ammo[], gear[] }
//!   - `price-index.json`：物品 id -> [pvp当前价, pvp24h均价, pvp最高商人收购, pve…, pvps…]（轻量，主窗口用）
//!   - `market-dump.json`：{ barters[], crafts[], hideout: { mode, modules[] } }
//!
//! 写完立刻广播 `prices:updated`，并把按旧价缓存过的内存索引作废。

use crate::keys;
use crate::state::AppState;
use crate::watch::now_ms;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

const BASE: &str = "https://json.tarkov.dev";
const UA: &str = "AquaMap/2.6 (+https://github.com/Watermiao1/Aquamap)";

/// 内部模式键 -> 上游路径名（PVPS 在上游叫 pvp-season）
const UPSTREAM: [(&str, &str); 3] = [
    ("regular", "regular"),
    ("pve", "pve"),
    ("pvps", "pvp-season"),
];

/// 商人 id 前缀对应的中文昵称（上游只给 normalizedName）
const TRADER_ZH: [(&str, &str); 16] = [
    ("prapor", "俄商"),
    ("therapist", "医生"),
    ("fence", "商人"),
    ("skier", "滑雪者"),
    ("peacekeeper", "维和者"),
    ("mechanic", "机械师"),
    ("ragman", "拉格曼"),
    ("jaeger", "猎人"),
    ("lightkeeper", "灯塔商人"),
    ("taran", "塔兰"),
    ("radio-station", "无线电台"),
    ("btr-driver", "BTR 司机"),
    ("ref", "竞技场裁判"),
    ("mr-kerman", "克尔曼"),
    ("voevoda", "沃耶沃达"),
    ("survivor", "幸存者"),
];

const AMMO_KEYS: [&str; 17] = [
    "caliber",
    "damage",
    "armorDamage",
    "fragmentationChance",
    "ricochetChance",
    "penetrationPower",
    "penetrationPowerDeviation",
    "accuracyModifier",
    "recoilModifier",
    "initialSpeed",
    "lightBleedModifier",
    "heavyBleedModifier",
    "stackMaxSize",
    "tracer",
    "tracerColor",
    "projectileCount",
    "ammoType",
];

const GEAR_KEYS: [&str; 15] = [
    "class",
    "durability",
    "material",
    "zones",
    "armorType",
    "speedPenalty",
    "turnPenalty",
    "ergoPenalty",
    "blindnessProtection",
    "blocksEarpiece",
    "blocksEyewear",
    "blocksFaceCover",
    "blocksHeadwear",
    "defaultPreset",
    "weight",
];

static REFRESHING: AtomicBool = AtomicBool::new(false);

/// 最近一次成功的 ISO 时间（refreshData 的返回里带给按钮）
static LAST_AT: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

fn as_values<'a>(v: &'a Value) -> Vec<&'a Value> {
    match v {
        Value::Array(a) => a.iter().collect(),
        Value::Object(o) => o.values().collect(),
        _ => Vec::new(),
    }
}

fn s_of<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(|x| x.as_str()).unwrap_or("")
}

/// 上游 name/shortName 是 i18n 键（"<24位id> Name"），没翻译到的会漏到界面上
fn is_i18n_key(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() < 25 {
        return false;
    }
    bytes[..24].iter().all(|b| b.is_ascii_hexdigit()) && bytes[24] == b' '
}

fn iso_now() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0) as i64;
    let days = secs.div_euclid(86400);
    let rem = secs.rem_euclid(86400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.000Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

/// 1970-01-01 起的天数 -> (年, 月, 日)（Howard Hinnant 的算法，避免引入 chrono）
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(180))
        .user_agent(UA)
        .build()
        .map_err(|e| e.to_string())
}

fn get(client: &reqwest::blocking::Client, upstream_mode: &str, name: &str) -> Result<Value, String> {
    let url = format!("{BASE}/{upstream_mode}/{name}");
    let resp = client.get(&url).send().map_err(|e| format!("{url} -> {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("{url} -> HTTP {}", resp.status().as_u16()));
    }
    let text = resp.text().map_err(|e| format!("{url} 读取失败：{e}"))?;
    let root: Value = serde_json::from_str(&text).map_err(|e| format!("{url} 解析失败：{e}"))?;
    Ok(root.get("data").cloned().unwrap_or(Value::Null))
}

fn write_atomic(path: &Path, text: &str) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("{} 建目录失败：{e}", dir.display()))?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, text).map_err(|e| format!("{} 写入失败：{e}", tmp.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("{} 落盘失败：{e}", path.display()))
}

fn num_of(it: &Value, key: &str) -> Value {
    it.get(key).cloned().unwrap_or(Value::Null)
}

fn vendor_of(s: &Value) -> Value {
    if let Some(v) = s.get("vendor") {
        let name = v.get("name").and_then(|x| x.as_str()).unwrap_or("");
        if !name.is_empty() {
            return json!(name);
        }
        if let Some(id) = v.get("id") {
            if !id.is_null() {
                return id.clone();
            }
        }
    }
    s.get("trader").cloned().unwrap_or(Value::Null)
}

fn trade_list(it: &Value, a: &str, b: &str) -> Value {
    let arr: Vec<Value> = it
        .get(a)
        .and_then(|v| v.as_array())
        .or_else(|| it.get(b).and_then(|v| v.as_array()))
        .cloned()
        .unwrap_or_default();
    Value::Array(
        arr.iter()
            .filter_map(|s| {
                let t = vendor_of(s);
                let p = s
                    .get("priceRUB")
                    .or_else(|| s.get("price"))
                    .cloned()
                    .unwrap_or(Value::Null);
                let pv = p.as_f64().unwrap_or(0.0);
                if t.is_null() || pv <= 0.0 {
                    return None;
                }
                Some(json!({ "t": t, "p": p }))
            })
            .collect(),
    )
}

fn price_of(it: &Value) -> Value {
    if !it.is_object() {
        return Value::Null;
    }
    let ch48p = match it.get("changeLast48hPercent").and_then(|v| v.as_f64()) {
        // tarkov.dev 这里**已经是百分数**（-0.96 = -0.96%），别再多乘 100
        Some(x) => json!((x * 100.0).round() / 100.0),
        None => Value::Null,
    };
    json!({
        "base": num_of(it, "basePrice"),
        "last": num_of(it, "lastLowPrice"),
        "avg": num_of(it, "avg24hPrice"),
        "low24": num_of(it, "low24hPrice"),
        "high24": num_of(it, "high24hPrice"),
        "ch48": num_of(it, "changeLast48h"),
        "ch48p": ch48p,
        "offers": num_of(it, "lastOfferCount"),
        "updated": num_of(it, "updated"),
        "scan": num_of(it, "lastScan"),
        "sell": trade_list(it, "sellFor", "sellToTrader"),
        "buy": trade_list(it, "buyFor", "buyFromTrader"),
    })
}

fn pick(o: &Value, keys: &[&str]) -> Map<String, Value> {
    let mut out = Map::new();
    for k in keys {
        if let Some(v) = o.get(*k) {
            if !v.is_null() {
                out.insert((*k).to_string(), v.clone());
            }
        }
    }
    out
}

fn zh_str<'a>(map: &'a Value, key: &str) -> &'a str {
    map.get(key).and_then(|v| v.as_str()).unwrap_or("")
}

fn build_traders(traders_r: &Value, traders_zh: &Value) -> Value {
    let root = if traders_r.get("traders").is_some() {
        traders_r.get("traders").unwrap()
    } else {
        traders_r
    };
    let mut out = Map::new();
    for t in as_values(root) {
        let id = s_of(t, "id");
        if id.is_empty() {
            continue;
        }
        let normalized = s_of(t, "normalizedName");
        let zh_name = zh_str(traders_zh, &format!("{id} Nickname"));
        let name = TRADER_ZH
            .iter()
            .find(|(slug, _)| *slug == normalized)
            .map(|(_, n)| n.to_string())
            .filter(|_| !normalized.is_empty())
            .unwrap_or_else(|| {
                if !zh_name.is_empty() {
                    zh_name.to_string()
                } else if !normalized.is_empty() {
                    normalized.to_string()
                } else {
                    id.to_string()
                }
            });
        out.insert(
            id.to_string(),
            json!({
                "slug": if normalized.is_empty() { Value::Null } else { json!(normalized) },
                "name": name,
            }),
        );
    }
    Value::Object(out)
}

fn add_categories(cats: &mut Map<String, Value>, obj: &Value, kind: &str, zh: &Value) {
    for c in as_values(obj) {
        let id = s_of(c, "id");
        if id.is_empty() {
            continue;
        }
        let by_id = zh_str(zh, &format!("{id} Name"));
        let by_name = zh_str(zh, s_of(c, "name"));
        let raw_name = s_of(c, "name");
        let name = if !by_id.is_empty() {
            by_id.to_string()
        } else if !by_name.is_empty() {
            by_name.to_string()
        } else if !raw_name.is_empty() {
            raw_name.to_string()
        } else {
            id.to_string()
        };
        if let Some(existing) = cats.get_mut(id) {
            if kind == "handbook" {
                existing["handbook"] = json!(true);
            }
            continue;
        }
        let parent = c
            .get("parent")
            .map(|p| {
                if let Some(s) = p.as_str() {
                    json!(s)
                } else {
                    p.get("id").cloned().unwrap_or(Value::Null)
                }
            })
            .unwrap_or(Value::Null);
        cats.insert(
            id.to_string(),
            json!({
                "id": id,
                "name": name,
                "parent": parent,
                "kind": kind,
                "handbook": kind == "handbook",
            }),
        );
    }
}

struct EconomyParts<'a> {
    items_r: &'a Value,
    items_p: &'a Value,
    items_s: &'a Value,
    pvps_ok: bool,
    zh: &'a Value,
    en: &'a Value,
}

/// economy-dump.json 的 payload（不做 I/O，便于单测/离线重组）
fn build_economy(p: EconomyParts<'_>, traders: Value) -> Value {
    let list_r = as_values(if p.items_r.get("items").is_some() {
        p.items_r.get("items").unwrap()
    } else {
        p.items_r
    });
    let list_p = as_values(if p.items_p.get("items").is_some() {
        p.items_p.get("items").unwrap()
    } else {
        p.items_p
    });
    let list_s = as_values(if p.items_s.get("items").is_some() {
        p.items_s.get("items").unwrap()
    } else {
        p.items_s
    });
    let by_p: HashMap<&str, &Value> = list_p.iter().map(|x| (s_of(x, "id"), *x)).collect();
    let by_s: HashMap<&str, &Value> = list_s.iter().map(|x| (s_of(x, "id"), *x)).collect();

    let zh_name = |id: &str| zh_str(p.zh, &format!("{id} Name")).to_string();
    let zh_short = |id: &str| zh_str(p.zh, &format!("{id} ShortName")).to_string();
    let en_name = |id: &str| zh_str(p.en, &format!("{id} Name")).to_string();
    let en_short = |id: &str| zh_str(p.en, &format!("{id} ShortName")).to_string();

    let mut cats: Map<String, Value> = Map::new();
    for (key, kind) in [("itemCategories", "item"), ("handbookCategories", "handbook")] {
        if let Some(obj) = p.items_r.get(key) {
            add_categories(&mut cats, obj, kind, p.zh);
        }
    }
    let mut categories: Vec<Value> = cats.into_values().collect();
    categories.sort_by(|a, b| s_of(a, "name").cmp(s_of(b, "name")));

    let mut items: Vec<Value> = Vec::new();
    let mut ammo: Vec<Value> = Vec::new();
    let mut gear: Vec<Value> = Vec::new();
    let mut keys: Vec<Value> = Vec::new();

    for it in list_r {
        let id = s_of(it, "id");
        if id.is_empty() {
            continue;
        }
        let empty = Value::Null;
        let other = by_p.get(id).copied().unwrap_or(&empty);
        let season = by_s.get(id).copied().unwrap_or(&empty);
        let types = it.get("types").cloned().unwrap_or(json!([]));
        let props = it.get("properties").cloned().unwrap_or(json!({}));
        let props_type = s_of(&props, "propertiesType");

        let name = {
            let zh = zh_name(id);
            if !zh.is_empty() {
                zh
            } else if is_i18n_key(s_of(it, "name")) {
                let en = en_name(id);
                if en.is_empty() {
                    id.to_string()
                } else {
                    en
                }
            } else {
                s_of(it, "name").to_string()
            }
        };
        let short = {
            let zh = zh_short(id);
            if !zh.is_empty() {
                json!(zh)
            } else if is_i18n_key(s_of(it, "shortName")) {
                let en = en_short(id);
                if en.is_empty() {
                    Value::Null
                } else {
                    json!(en)
                }
            } else if s_of(it, "shortName").is_empty() {
                Value::Null
            } else {
                json!(s_of(it, "shortName"))
            }
        };
        let name_en = if is_i18n_key(s_of(it, "name")) {
            json!(en_name(id))
        } else {
            json!(s_of(it, "name"))
        };
        let short_en = if is_i18n_key(s_of(it, "shortName")) {
            json!(en_short(id))
        } else {
            json!(s_of(it, "shortName"))
        };
        let cat = it
            .get("categories")
            .and_then(|v| v.as_array())
            .and_then(|a| a.first())
            .cloned()
            .unwrap_or(Value::Null);
        let prices = json!({
            "regular": price_of(it),
            "pve": price_of(other),
            // 赛季整份没抓到时写 null，渲染层 `p[mode] || p.regular` 才会退回 PVP
            "pvps": if p.pvps_ok { price_of(season) } else { Value::Null },
        });
        let rec = json!({
            "id": id,
            "name": name,
            "short": short,
            "nameEn": name_en,
            "shortEn": short_en,
            "w": it.get("width").and_then(|v| v.as_u64()).unwrap_or(1),
            "h": it.get("height").and_then(|v| v.as_u64()).unwrap_or(1),
            "weight": num_of(it, "weight"),
            "bg": num_of(it, "backgroundColor"),
            "types": types,
            "cat": cat,
            "cats": it.get("handbookCategories").cloned().unwrap_or(json!([])),
            "propsType": if props_type.is_empty() { Value::Null } else { json!(props_type) },
            "wiki": num_of(it, "wikiLink"),
            "minFlea": num_of(it, "minLevelForFlea"),
            "icon": format!("{id}-icon.webp"),
            "grid": format!("{id}-grid.webp"),
            "p": prices,
        });
        items.push(rec.clone());

        if props_type == "ItemPropertiesAmmo" {
            let mut m = json!({
                "id": id,
                "name": name,
                "short": short,
                "weight": num_of(it, "weight"),
            });
            if let Some(obj) = m.as_object_mut() {
                for (k, v) in pick(&props, &AMMO_KEYS) {
                    obj.insert(k, v);
                }
                obj.insert("p".into(), prices.clone());
            }
            ammo.push(m);
        }
        if props_type == "ItemPropertiesKey" {
            keys.push(json!({
                "id": id,
                "name": name,
                "short": short,
                "uses": num_of(&props, "uses"),
                "weight": num_of(it, "weight"),
                "p": prices.clone(),
            }));
        }
        if matches!(
            props_type,
            "ItemPropertiesArmor"
                | "ItemPropertiesHelmet"
                | "ItemPropertiesChestRig"
                | "ItemPropertiesArmorAttachment"
        ) {
            let mut m = json!({
                "id": id,
                "name": name,
                "short": short,
                "propsType": props_type,
                "types": types,
            });
            if let Some(obj) = m.as_object_mut() {
                for (k, v) in pick(&props, &GEAR_KEYS) {
                    obj.insert(k, v);
                }
                obj.insert("p".into(), prices.clone());
            }
            gear.push(m);
        }
    }

    keys.sort_by(|a, b| s_of(a, "name").cmp(s_of(b, "name")));
    ammo.sort_by(|a, b| {
        let pa = a.get("penetrationPower").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let pb = b.get("penetrationPower").and_then(|v| v.as_f64()).unwrap_or(0.0);
        pb.partial_cmp(&pa)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| s_of(a, "name").cmp(s_of(b, "name")))
    });

    json!({
        "fetchedAt": iso_now(),
        "source": "json.tarkov.dev (tarkov.dev)",
        "attribution": "物品与价格数据来自 tarkov.dev（https://tarkov.dev），游戏素材版权归 Battlestate Games 所有。",
        "modes": ["regular", "pve", "pvps"],
        "traders": traders,
        "categories": categories,
        "items": items,
        "keys": keys,
        "ammo": ammo,
        "gear": gear,
    })
}

/// 轻量价格索引：主地图窗口只为了"任务要交的东西值多少钱"不该解析 8MB
fn build_price_index(payload: &Value) -> Value {
    let mut idx = Map::new();
    if let Some(items) = payload.get("items").and_then(|v| v.as_array()) {
        for it in items {
            let id = s_of(it, "id");
            if id.is_empty() {
                continue;
            }
            let p = it.get("p").cloned().unwrap_or(json!({}));
            let trip = |mode: &str| -> [Value; 3] {
                let q = p.get(mode).cloned().unwrap_or(Value::Null);
                if !q.is_object() {
                    return [Value::Null, Value::Null, Value::Null];
                }
                let mut trader: Option<f64> = None;
                if let Some(sell) = q.get("sell").and_then(|v| v.as_array()) {
                    for s in sell {
                        if let Some(v) = s.get("p").and_then(|v| v.as_f64()) {
                            if trader.map(|t| v > t).unwrap_or(true) {
                                trader = Some(v);
                            }
                        }
                    }
                }
                [
                    q.get("last").cloned().unwrap_or(Value::Null),
                    q.get("avg").cloned().unwrap_or(Value::Null),
                    trader.map(|v| json!(v)).unwrap_or(Value::Null),
                ]
            };
            let a = trip("regular");
            let b = trip("pve");
            let c = trip("pvps");
            idx.insert(
                id.to_string(),
                json!([a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]]),
            );
        }
    }
    json!({
        "fetchedAt": payload.get("fetchedAt").cloned().unwrap_or(Value::Null),
        "note": "物品 -> [pvp当前价, pvp24h均价, pvp最高商人收购, pve当前价, pve24h均价, pve最高商人收购, pvps当前价, pvps24h均价, pvps最高商人收购]",
        "attribution": payload.get("attribution").cloned().unwrap_or(Value::Null),
        "data": Value::Object(idx),
    })
}

// ---------------------------------------------------------------------------
// market-dump.json（交换 / 制作 / 藏身处）
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
enum Field {
    Flea,
    Sell,
}

type Prices = HashMap<String, HashMap<String, (Option<f64>, Option<f64>)>>;

fn prices_from_items(items: &[Value]) -> Prices {
    let mut map: Prices = HashMap::new();
    for it in items {
        let id = s_of(it, "id");
        if id.is_empty() {
            continue;
        }
        let mut modes: HashMap<String, (Option<f64>, Option<f64>)> = HashMap::new();
        for mode in ["regular", "pve"] {
            let p = it.get("p").and_then(|v| v.get(mode)).cloned().unwrap_or(Value::Null);
            let flea = ["avg", "last", "base"]
                .iter()
                .find_map(|k| p.get(*k).and_then(|v| v.as_f64()))
                .filter(|v| *v > 0.0);
            let sell = p
                .get("sell")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|s| s.get("p").and_then(|v| v.as_f64()))
                        .filter(|v| *v > 0.0)
                        .fold(None::<f64>, |acc, v| Some(acc.map(|a| a.max(v)).unwrap_or(v)))
                })
                .unwrap_or(None);
            modes.insert(mode.to_string(), (flea, sell));
        }
        map.insert(id.to_string(), modes);
    }
    map
}

fn sum_price(prices: &Prices, mode: &str, items: &[Value], field: Field) -> Value {
    let mut sum = 0.0f64;
    let mut hit = 0usize;
    for x in items {
        let id = s_of(x, "item");
        let count = x.get("count").and_then(|v| v.as_f64()).unwrap_or(1.0);
        let Some(rec) = prices.get(id).and_then(|m| m.get(mode)) else {
            continue;
        };
        let v = match field {
            Field::Flea => rec.0,
            Field::Sell => rec.1,
        };
        if let Some(v) = v {
            if v > 0.0 {
                sum += v * count;
                hit += 1;
            }
        }
    }
    if hit > 0 {
        json!(sum.round())
    } else {
        Value::Null
    }
}

fn item_counts(list: Option<&Vec<Value>>) -> Vec<Value> {
    list.map(|arr| {
        arr.iter()
            .filter_map(|r| {
                let item = s_of(r, "item");
                if item.is_empty() {
                    return None;
                }
                Some(json!({ "item": item, "count": r.get("count").cloned().unwrap_or(json!(1)) }))
            })
            .collect()
    })
    .unwrap_or_default()
}

/// 拉 market 的三张表并拼 payload
fn build_market(
    client: &reqwest::blocking::Client,
    econ_items: &[Value],
) -> (Value, usize, usize, usize) {
    let prices = prices_from_items(econ_items);
    let mut traders: Map<String, Value> = Map::new();
    let mut barters: Vec<Value> = Vec::new();
    let mut crafts: Vec<Value> = Vec::new();
    let mut per: Vec<(String, usize, usize)> = Vec::new();

    for (mode, upstream) in UPSTREAM.iter().take(2) {
        if let Ok(t) = get(client, upstream, "traders") {
            let root = if t.get("traders").is_some() { t.get("traders").unwrap().clone() } else { t };
            for x in as_values(&root) {
                let id = s_of(x, "id");
                if id.is_empty() {
                    continue;
                }
                let normalized = s_of(x, "normalizedName");
                let name = s_of(x, "name");
                let value = if !normalized.is_empty() {
                    normalized
                } else if !name.is_empty() {
                    name
                } else {
                    id
                };
                traders.insert(id.to_string(), json!(value));
            }
        }

        let raw_barters: Vec<Value> = match get(client, upstream, "barters") {
            Ok(v) => as_values(&v).into_iter().cloned().collect(),
            Err(e) => {
                eprintln!("[econ] barters({mode}) 拉取失败：{e}");
                Vec::new()
            }
        };
        for b in &raw_barters {
            let require = item_counts(b.get("requiredItems").and_then(|v| v.as_array()));
            let reward = b
                .get("offeredItem")
                .and_then(|o| {
                    let item = s_of(o, "item");
                    if item.is_empty() {
                        None
                    } else {
                        Some(vec![json!({ "item": item, "count": o.get("count").cloned().unwrap_or(json!(1)) })])
                    }
                })
                .unwrap_or_default();
            let trader_id = b.get("trader").cloned().unwrap_or(Value::Null);
            let trader_name = trader_id
                .as_str()
                .and_then(|id| traders.get(id).cloned())
                .or_else(|| trader_id.as_str().map(|s| json!(s)))
                .unwrap_or(Value::Null);
            barters.push(json!({
                "id": b.get("id").cloned().unwrap_or(Value::Null),
                "mode": mode,
                "traderId": trader_id,
                "trader": trader_name,
                "level": b.get("minTraderLevel").cloned().unwrap_or(Value::Null),
                "taskUnlock": b.get("taskUnlock").cloned().unwrap_or(Value::Null),
                "require": require,
                "reward": reward,
                "sourcePrice": Value::Null,
                "targetPrice": Value::Null,
                "targetSellerPrice": Value::Null,
            }));
            let n = barters.len() - 1;
            barters[n]["sourcePrice"] = sum_price(&prices, mode, &require, Field::Flea);
            barters[n]["targetPrice"] = sum_price(&prices, mode, &reward, Field::Flea);
            barters[n]["targetSellerPrice"] = sum_price(&prices, mode, &reward, Field::Sell);
        }

        let raw_crafts: Vec<Value> = match get(client, upstream, "crafts") {
            Ok(v) => as_values(&v).into_iter().cloned().collect(),
            Err(e) => {
                eprintln!("[econ] crafts({mode}) 拉取失败：{e}");
                Vec::new()
            }
        };
        for c in &raw_crafts {
            let require: Vec<Value> = c
                .get("requiredItems")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|r| {
                            let item = s_of(r, "item");
                            if item.is_empty() {
                                return None;
                            }
                            let tool = r
                                .get("attributes")
                                .and_then(|a| a.get("tool"))
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false);
                            Some(json!({
                                "item": item,
                                "count": r.get("count").cloned().unwrap_or(json!(1)),
                                "tool": tool,
                            }))
                        })
                        .collect()
                })
                .unwrap_or_default();
            let reward = c
                .get("productItem")
                .and_then(|o| {
                    let item = s_of(o, "item");
                    if item.is_empty() {
                        None
                    } else {
                        Some(vec![json!({ "item": item, "count": o.get("count").cloned().unwrap_or(json!(1)) })])
                    }
                })
                .unwrap_or_default();
            crafts.push(json!({
                "id": c.get("id").cloned().unwrap_or(Value::Null),
                "mode": mode,
                "stationId": c.get("station").cloned().unwrap_or(Value::Null),
                "level": c.get("level").cloned().unwrap_or(Value::Null),
                "taskUnlock": c.get("taskUnlock").cloned().unwrap_or(Value::Null),
                "duration": c.get("duration").cloned().unwrap_or(Value::Null),
                "require": require,
                "reward": reward,
            }));
        }
        per.push((mode.to_string(), raw_barters.len(), raw_crafts.len()));
    }

    // 藏身处：两模式结构相同，有 pve 就用 pve
    let (hideout_mode, hideout) = match get(client, "pve", "hideout") {
        Ok(v) => ("pve", v),
        Err(e) => {
            eprintln!("[econ] hideout(pve) 拉取失败：{e}，改用 regular");
            match get(client, "regular", "hideout") {
                Ok(v) => ("regular", v),
                Err(e2) => {
                    eprintln!("[econ] hideout(regular) 也失败：{e2}");
                    ("pve", json!({}))
                }
            }
        }
    };
    let mut modules: Vec<Value> = as_values(&hideout)
        .into_iter()
        .filter_map(|m| {
            let id = s_of(m, "id");
            if id.is_empty() {
                return None;
            }
            let levels: Vec<Value> = m
                .get("levels")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .map(|l| {
                            let req: Vec<Value> = l
                                .get("itemRequirements")
                                .and_then(|v| v.as_array())
                                .map(|rs| {
                                    rs.iter()
                                        .filter_map(|r| {
                                            let item = s_of(r, "item");
                                            if item.is_empty() {
                                                return None;
                                            }
                                            let fir = r
                                                .get("attributes")
                                                .and_then(|a| a.get("foundInRaid"))
                                                .and_then(|v| v.as_bool())
                                                .unwrap_or(false);
                                            let mut o = Map::new();
                                            o.insert("item".into(), json!(item));
                                            o.insert(
                                                "count".into(),
                                                r.get("count").cloned().unwrap_or(json!(1)),
                                            );
                                            if fir {
                                                o.insert("fir".into(), json!(true));
                                            }
                                            Some(Value::Object(o))
                                        })
                                        .collect()
                                })
                                .unwrap_or_default();
                            let station_levels: Vec<Value> = l
                                .get("stationLevelRequirements")
                                .and_then(|v| v.as_array())
                                .map(|sl| {
                                    sl.iter()
                                        .filter_map(|s| {
                                            let station = s_of(s, "station");
                                            if station.is_empty() {
                                                return None;
                                            }
                                            Some(json!({ "station": station, "level": s.get("level").cloned().unwrap_or(Value::Null) }))
                                        })
                                        .collect()
                                })
                                .unwrap_or_default();
                            let mut rec = Map::new();
                            rec.insert(
                                "level".into(),
                                l.get("level").cloned().unwrap_or(Value::Null),
                            );
                            rec.insert(
                                "constructionTime".into(),
                                l.get("constructionTime").cloned().unwrap_or(Value::Null),
                            );
                            rec.insert("requirements".into(), Value::Array(req));
                            if !station_levels.is_empty() {
                                rec.insert("stationLevels".into(), Value::Array(station_levels));
                            }
                            Value::Object(rec)
                        })
                        .collect()
                })
                .unwrap_or_default();
            let name = m.get("name").cloned().unwrap_or(Value::Null);
            let normalized = m.get("normalizedName").cloned().unwrap_or(Value::Null);
            Some(json!({
                "id": id,
                "name": if name.is_null() { Value::Null } else { name },
                "normalizedName": if normalized.is_null() { Value::Null } else { normalized },
                "levels": levels,
            }))
        })
        .collect();
    modules.sort_by(|a, b| s_of(a, "id").cmp(s_of(b, "id")));

    let payload = json!({
        "fetchedAt": iso_now(),
        "source": "json.tarkov.dev (tarkov.dev)",
        "attribution": "数据来自 tarkov.dev（https://tarkov.dev），游戏素材版权归 Battlestate Games 所有。",
        "barters": barters,
        "crafts": crafts,
        "hideout": { "mode": hideout_mode, "modules": modules },
    });
    let nb: usize = per.iter().map(|(_, b, _)| *b).sum();
    let nc: usize = per.iter().map(|(_, _, c)| *c).sum();
    let nm = modules_len(&payload);
    (payload, nb, nc, nm)
}

fn modules_len(market: &Value) -> usize {
    market
        .get("hideout")
        .and_then(|h| h.get("modules"))
        .and_then(|m| m.as_array())
        .map(|a| a.len())
        .unwrap_or(0)
}

/// 真正干活的部分（不开 GUI、不发事件，便于单测）：返回 `{economyOk, marketOk, ...}` 与错误
pub fn refresh_data(data_root: &Path) -> Value {
    let client = match client() {
        Ok(c) => c,
        Err(e) => return json!({ "ok": false, "error": e }),
    };

    let mut errors: Vec<String> = Vec::new();
    // ---- economy ----
    let mut economy_ok = false;
    let mut counts = json!({});
    let while_econ = (|| -> Result<(), String> {
        let items_r = get(&client, "regular", "items")?;
        let items_p = get(&client, "pve", "items")?;
        let (items_s, pvps_ok) = match get(&client, "pvp-season", "items") {
            Ok(v) => (v, true),
            Err(e) => {
                eprintln!("[econ] 赛季价抓取失败，PVPS 暂时按 PVP 显示：{e}");
                errors.push(format!("pvps: {e}"));
                (json!({ "items": {} }), false)
            }
        };
        let zh = get(&client, "regular", "items_zh")?;
        let en = get(&client, "regular", "items_en").unwrap_or(json!({}));
        let traders_r = get(&client, "regular", "traders")?;
        let traders_zh = get(&client, "regular", "traders_zh").unwrap_or(json!({}));
        let traders = build_traders(&traders_r, &traders_zh);
        let payload = build_economy(
            EconomyParts {
                items_r: &items_r,
                items_p: &items_p,
                items_s: &items_s,
                pvps_ok,
                zh: &zh,
                en: &en,
            },
            traders,
        );
        let text = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
        write_atomic(&data_root.join("economy-dump.json"), &text)?;
        let idx = build_price_index(&payload);
        let idx_text = serde_json::to_string(&idx).map_err(|e| e.to_string())?;
        write_atomic(&data_root.join("price-index.json"), &idx_text)?;
        counts = json!({
            "items": payload.get("items").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
            "ammo": payload.get("ammo").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
            "gear": payload.get("gear").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
            "keys": payload.get("keys").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
            "categories": payload.get("categories").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0),
            "bytes": text.len(),
        });
        // 改枪指南的精简表顺手一起重算：同一份 17 MB items，槽位/模块量级都是一次遍历
        match crate::gunsmith::write_dump(&data_root, &items_r) {
            Ok((nw, nm, nbytes)) => {
                counts["gunsmithWeapons"] = json!(nw);
                counts["gunsmithMods"] = json!(nm);
                counts["gunsmithBytes"] = json!(nbytes);
            }
            Err(e) => eprintln!("[econ] gunsmith-dump 写入失败：{e}"),
        }
        economy_ok = true;
        Ok(())
    })();
    if let Err(e) = while_econ {
        eprintln!("[econ] economy 刷新失败：{e}");
        errors.push(format!("economy: {e}"));
    }

    // ---- market（价格折算用刚刷出来的 items）----
    let mut market_ok = false;
    let mut market_counts = json!({});
    {
        let econ_path = data_root.join("economy-dump.json");
        let econ_items: Vec<Value> = std::fs::read_to_string(&econ_path)
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .and_then(|v| v.get("items").and_then(|i| i.as_array()).cloned())
            .unwrap_or_default();
        let (payload, nb, nc, modules) = build_market(&client, &econ_items);
        match serde_json::to_string(&payload)
            .map_err(|e| e.to_string())
            .and_then(|text| {
                write_atomic(&data_root.join("market-dump.json"), &text)?;
                Ok(text.len())
            }) {
            Ok(bytes) => {
                market_ok = true;
                market_counts = json!({ "barters": nb, "crafts": nc, "modules": modules, "bytes": bytes });
            }
            Err(e) => {
                eprintln!("[econ] market 写入失败：{e}");
                errors.push(format!("market: {e}"));
            }
        }
    }

    let ok = economy_ok || market_ok;
    let at = iso_now();
    if ok {
        *LAST_AT.lock().unwrap() = Some(at.clone());
        eprintln!(
            "[econ] 刷新完成：economy {} / market {}",
            if economy_ok { "OK" } else { "失败" },
            if market_ok { "OK" } else { "失败" }
        );
    }
    json!({
        "ok": ok,
        "pricesUpdated": ok,
        "economyOk": economy_ok,
        "marketOk": market_ok,
        "at": if ok { json!(at) } else { Value::Null },
        "counts": counts,
        "marketCounts": market_counts,
        "error": if errors.is_empty() { Value::Null } else { json!(errors.join(" / ")) },
    })
}

/// 跑一轮刷新（带"正在跑"互斥 + 成功后作废索引/广播）。手动刷新与后台定时器共用。
fn run_once(app: &AppHandle) -> Value {
    if REFRESHING.swap(true, Ordering::SeqCst) {
        return json!({ "ok": false, "busy": true, "pricesUpdated": false });
    }
    let data_root = app.state::<AppState>().data_root.clone();
    let t0 = std::time::Instant::now();
    let mut res = refresh_data(&data_root);
    REFRESHING.store(false, Ordering::SeqCst);
    res["busy"] = json!(false);
    res["ms"] = json!(t0.elapsed().as_millis() as u64);
    if res.get("pricesUpdated").and_then(|v| v.as_bool()).unwrap_or(false) {
        // 按旧价建好的内存索引全部作废（OCR 查价 / 换交换算价 / 改枪指南）
        keys::invalidate_economy();
        crate::gunsmith::invalidate();
        let _ = app.emit(
            "prices:updated",
            json!({ "at": res.get("at").cloned().unwrap_or(Value::Null), "now": now_ms() }),
        );
    }
    res
}

/// `data:refresh`：手动刷新价格（不排队：正在跑就回报 busy）
pub fn refresh(app: &AppHandle) -> Value {
    run_once(app)
}

/// 后台价格刷新（对齐 Electron 版）：启动 5 s 后跑第一轮，之后每 10 分钟一轮。
///
/// 关掉「识物（OCR 查价）」就不再刷价格（用户 2026-11-26 的口径：价格只服务于资料库）。
/// Electron 版还会在局内跳过定时器那一轮；本移植版日志里没有可靠的"战局结束"信号，
/// 与其误判成"一直在局内、永不刷新"，不如照刷 —— 写盘是原子 rename，索引是惰性重建。
pub fn spawn(app: AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(5));
        loop {
            let (enabled, data_root) = {
                let st = app.state::<AppState>();
                let cfg = st.settings.lock().unwrap();
                (
                    crate::settings::b(&cfg, "ocrEnabled", true),
                    st.data_root.clone(),
                )
            };
            if enabled {
                let res = run_once(&app);
                if res.get("busy").and_then(|v| v.as_bool()).unwrap_or(false) {
                    eprintln!("[econ] 上一轮还在刷新，本轮跳过");
                } else {
                    eprintln!(
                        "[econ] 后台刷新：pricesUpdated={} 用时 {} ms",
                        res.get("pricesUpdated").and_then(|v| v.as_bool()).unwrap_or(false),
                        res.get("ms").and_then(|v| v.as_u64()).unwrap_or(0)
                    );
                }
            } else {
                eprintln!("[econ] 识物已关闭 -> 跳过价格自动刷新（{data_root:?}）");
            }
            std::thread::sleep(Duration::from_secs(600));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn civil_dates_round_trip() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(19_723), (2024, 1, 1));
        assert_eq!(civil_from_days(20_806), (2026, 12, 19));
    }

    #[test]
    fn detects_i18n_keys() {
        assert!(is_i18n_key("69bb3f5f9c8f1a0b2c3d4e5f Name"));
        assert!(!is_i18n_key("AK-74N"));
        assert!(!is_i18n_key("69bb3f5f9c8f1a0b2c3d4e5f"));
    }

    #[test]
    fn prices_and_index_are_built() {
        let items_r = json!({
            "items": [
                {"id":"i1","name":"k1","shortName":"k2","width":2,"height":1,
                 "avg24hPrice":1000,"lastLowPrice":900,"basePrice":800,
                 "sellFor":[{"vendor":{"name":"prapor"},"priceRUB":600}],
                 "buyFor":[{"vendor":{"id":"t2"},"priceRUB":1200}],
                 "properties":{"propertiesType":"ItemPropertiesAmmo","caliber":"5.45"}},
                {"id":"i2","name":"k3","properties":{}}
            ],
            "itemCategories":{"c1":{"id":"c1","name":"c1 Name"}},
            "handbookCategories":{"c2":{"id":"c2","name":"c2 Name","parent":{"id":"c1"}}}
        });
        let zh = json!({"i1 Name":"子弹","i1 ShortName":"弹","c1 Name":"弹药"});
        let payload = build_economy(
            EconomyParts {
                items_r: &items_r,
                items_p: &json!({"items":[{"id":"i1","avg24hPrice":2000}]}),
                items_s: &json!({"items":[]}),
                pvps_ok: false,
                zh: &zh,
                en: &json!({}),
            },
            json!({}),
        );
        let items = payload["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["name"], "子弹");
        assert_eq!(items[0]["p"]["regular"]["avg"], 1000.0);
        assert_eq!(items[0]["p"]["pve"]["avg"], 2000.0);
        assert!(items[0]["p"]["pvps"].is_null());
        assert_eq!(payload["ammo"].as_array().unwrap().len(), 1);
        assert_eq!(payload["categories"].as_array().unwrap().len(), 2);

        let idx = build_price_index(&payload);
        assert_eq!(idx["data"]["i1"][0], 900.0);
        assert_eq!(idx["data"]["i1"][1], 1000.0);
        assert_eq!(idx["data"]["i1"][2], 600.0);
        // [pvp当前, pvp均价, pvp商人, pve当前, pve均价, pve商人, pvps…]
        assert_eq!(idx["data"]["i1"][3], Value::Null); // pve 没给 last
        assert_eq!(idx["data"]["i1"][4], 2000.0);
        assert!(idx["data"]["i1"][6].is_null());
    }

    #[test]
    fn sum_price_respects_counts_and_missing() {
        let items = vec![json!({"id":"a","p":{"pve":{"avg":100,"sell":[{"p":80}]}}})];
        let prices = prices_from_items(&items);
        let req = vec![json!({"item":"a","count":3}), json!({"item":"zzz","count":2})];
        assert_eq!(sum_price(&prices, "pve", &req, Field::Flea), 300.0);
        assert_eq!(sum_price(&prices, "pve", &req, Field::Sell), 240.0);
        assert!(sum_price(&prices, "regular", &req, Field::Flea).is_null());
    }

    #[test]
    fn atomic_write_replaces_file() {
        let dir = std::env::temp_dir().join("aq-econ-write");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("x.json");
        write_atomic(&p, "{\"a\":1}").unwrap();
        write_atomic(&p, "{\"a\":2}").unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "{\"a\":2}");
        assert!(!dir.join("x.json.tmp").exists());
    }

    /// 真联网：`cargo test -- --ignored` 才会跑（约 1 分钟、下载 ~10MB）
    #[test]
    #[ignore]
    fn refreshes_real_data_into_temp_dir() {
        let dir = std::env::temp_dir().join("aq-econ-real");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let res = refresh_data(&dir);
        assert_eq!(res["pricesUpdated"], true, "{res}");
        assert!(res["counts"]["items"].as_u64().unwrap_or(0) > 4000, "{res}");
        let econ: Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("economy-dump.json")).unwrap())
                .unwrap();
        assert!(econ["items"].as_array().unwrap().len() > 4000);
        let market: Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("market-dump.json")).unwrap())
                .unwrap();
        assert!(market["barters"].as_array().unwrap().len() > 500);
        assert!(market["hideout"]["modules"].as_array().unwrap().len() > 10);
        let idx: Value = serde_json::from_str(
            &std::fs::read_to_string(dir.join("price-index.json")).unwrap(),
        )
        .unwrap();
        assert!(idx["data"].as_object().unwrap().len() > 4000);
    }
}
