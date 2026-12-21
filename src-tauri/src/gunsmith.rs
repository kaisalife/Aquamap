//! 改枪指南：搜一把枪 → 自动算三套常用改法 → 展开"哪个配件装哪个槽"。
//!
//! 数据来源：
//!   - `gunsmith-dump.json`：从 `json.tarkov.dev/regular/items` 抽出来的**只含结构和数值**的
//!     精简表（枪的槽位 + 模块的槽位/后坐力系数/人机/冲突）。由 `build_dump` 生成，
//!     正常随价格刷新一起写盘；也可用 `--gunsmith-build` 手动重建。
//!   - `economy-dump.json`：物品中文名 / 图标 / 价格（运行时按 id 拼，dump 里不存）。
//!
//! 游戏里没有"官方预设的部件清单"可抄（`properties.presets` 只有预设 id），
//! 所以三套方案是**自动算**的：沿着槽位树挑模块，按目标函数取最优。
//! 后坐力按模块的 `recoilModifier` 连乘、人机按 `ergonomics` 累加，
//! 和游戏内的数值口径接近但不等同（游戏还有重量/人机权重等隐藏项），界面上标"估算"。

use crate::state::AppState;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

/// 槽位递归上限（枪 → 机匣 → 枪管 → 枪口 → 基座 已经 4 层了）
const MAX_DEPTH: usize = 5;

/// 不自动挑的槽：弹匣容量是个人习惯（10 发轻、60 发贵），弹膛是压进去的子弹
const AUTO_SKIP_SLOTS: &[&str] = &["MOD_MAGAZINE", "PATRON_IN_WEAPON"];

// ---------------------------------------------------------------------------
// 槽位 / 口径的中文名
// ---------------------------------------------------------------------------

const SLOT_ZH: &[(&str, &str)] = &[
    ("MOD_MUZZLE", "枪口"),
    ("MOD_STOCK", "枪托"),
    ("MOD_HANDGUARD", "护木"),
    ("MOD_PISTOL_GRIP", "手枪握把"),
    ("MOD_PISTOLGRIP", "手枪握把"),
    ("MOD_RECIEVER", "机匣"),
    ("MOD_RECEIVER", "机匣"),
    ("MOD_BARREL", "枪管"),
    ("MOD_GAS_BLOCK", "导气箍"),
    ("MOD_SIGHT_FRONT", "准星"),
    ("MOD_SIGHT_REAR", "照门"),
    ("MOD_MAGAZINE", "弹匣"),
    ("MOD_MOUNT", "基座"),
    ("MOD_TACTICAL", "战术设备"),
    ("MOD_TACTICAL001", "战术设备"),
    ("MOD_TACTICAL002", "战术设备"),
    ("MOD_CHARGE", "拉机柄"),
    ("MOD_BIPOD", "两脚架"),
    ("MOD_FOREGRIP", "前握把"),
    ("MOD_SCOPE", "瞄具"),
    ("MOD_HAMMER", "击锤"),
    ("MOD_TRIGGER", "扳机"),
    ("MOD_CATCH", "卡榫"),
    ("MOD_LAUNCHER", "榴弹发射器"),
    ("MOD_NVG", "夜视仪"),
    ("PATRON_IN_WEAPON", "弹膛"),
];

pub fn slot_zh(name: &str) -> String {
    SLOT_ZH
        .iter()
        .find(|(k, _)| *k == name)
        .map(|(_, v)| v.to_string())
        .unwrap_or_else(|| name.to_string())
}

const CALIBERS: &[(&str, &str)] = &[
    ("Caliber556x45NATO", "5.56x45 NATO"),
    ("Caliber545x39", "5.45x39"),
    ("Caliber762x39", "7.62x39"),
    ("Caliber762x51", "7.62x51"),
    ("Caliber762x54R", "7.62x54R"),
    ("Caliber762x25TT", "7.62x25 TT"),
    ("Caliber762x35", "7.62x35"),
    ("Caliber9x19PARA", "9x19"),
    ("Caliber9x18PM", "9x18 PM"),
    ("Caliber9x18PMM", "9x18 PMM"),
    ("Caliber9x21", "9x21"),
    ("Caliber9x39", "9x39"),
    ("Caliber9x33R", "9x33R"),
    ("Caliber12g", "12 号霰弹"),
    ("Caliber20g", "20 号霰弹"),
    ("Caliber23x75", "23x75"),
    ("Caliber366TKM", ".366 TKM"),
    ("Caliber40x46", "40x46 榴弹"),
    ("Caliber46x30", "4.6x30"),
    ("Caliber57x28", "5.7x28"),
    ("Caliber1143x23ACP", ".45 ACP"),
    ("Caliber127x55", "12.7x55"),
    ("Caliber127x33", "12.7x33"),
    ("Caliber127x99", "12.7x99"),
    ("Caliber86x70", "8.6x70"),
    ("Caliber93x64", "9.3x64"),
    ("Caliber68x51", "6.8x51"),
    ("Caliber784x49", "7.84x49"),
    ("Caliber58x42", "5.8x42"),
    ("Caliber26x75", "26x75 信号弹"),
    ("Caliber20x1mm", "20x1mm"),
    ("Caliber725", ".725"),
];

fn caliber_zh(cal: &str) -> String {
    if cal.is_empty() {
        return String::new();
    }
    CALIBERS
        .iter()
        .find(|(k, _)| *k == cal)
        .map(|(_, v)| v.to_string())
        .unwrap_or_else(|| cal.trim_start_matches("Caliber").to_string())
}

// ---------------------------------------------------------------------------
// dump 结构
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Slot {
    /// 槽位名（MOD_MUZZLE 这种）
    pub n: String,
    /// 必装槽（不装这把枪就组不起来）
    #[serde(default)]
    pub req: bool,
    /// 允许装的模块 id
    #[serde(default)]
    pub allow: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct ModItem {
    /// 人机工效增减（点数）
    #[serde(default)]
    pub e: f64,
    /// 后坐力系数（-0.05 = 该枪后坐力 -5%）
    #[serde(default)]
    pub rv: f64,
    /// 精度系数
    #[serde(default)]
    pub ac: f64,
    #[serde(default)]
    pub slots: Vec<Slot>,
    /// 冲突物品 id
    #[serde(default)]
    pub c: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Weapon {
    pub id: String,
    #[serde(default)]
    pub cal: String,
    #[serde(default)]
    pub e: f64,
    #[serde(default)]
    pub rv: f64,
    #[serde(default)]
    pub rh: f64,
    #[serde(default)]
    pub slots: Vec<Slot>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Dump {
    #[serde(default, rename = "generatedAt")]
    pub generated_at: String,
    #[serde(default)]
    pub weapons: Vec<Weapon>,
    #[serde(default)]
    pub mods: HashMap<String, ModItem>,
}

fn as_list(v: &Value) -> Vec<&Value> {
    match v {
        Value::Array(a) => a.iter().collect(),
        Value::Object(o) => o.values().collect(),
        _ => Vec::new(),
    }
}

fn num(v: &Value, key: &str) -> f64 {
    v.get(key).and_then(|x| x.as_f64()).unwrap_or(0.0)
}

fn slots_of(props: &Value) -> Vec<Slot> {
    props
        .get("slots")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|s| {
                    let name = s.get("name").and_then(|v| v.as_str()).unwrap_or("");
                    let allow: Vec<String> = s
                        .pointer("/filters/allowedItems")
                        .and_then(|v| v.as_array())
                        .map(|a| {
                            a.iter()
                                .filter_map(|x| x.as_str())
                                .map(|x| x.to_string())
                                .collect()
                        })
                        .unwrap_or_default();
                    // 没有可选件的槽（只按分类过滤的）没法算，直接丢掉
                    if name.is_empty() || allow.is_empty() {
                        return None;
                    }
                    Some(Slot {
                        n: name.to_string(),
                        req: s.get("required").and_then(|v| v.as_bool()).unwrap_or(false),
                        allow,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 从 `json.tarkov.dev/.../items` 抽精简表（纯函数，便于单测）
pub fn build_dump(items_root: &Value) -> Dump {
    let list = if items_root.get("items").is_some() {
        as_list(items_root.get("items").unwrap())
    } else {
        as_list(items_root)
    };
    let mut weapons: Vec<Weapon> = Vec::new();
    let mut mods: HashMap<String, ModItem> = HashMap::new();
    for it in list {
        let id = it.get("id").and_then(|v| v.as_str()).unwrap_or("");
        if id.is_empty() {
            continue;
        }
        let Some(props) = it.get("properties").filter(|p| p.is_object()) else {
            continue;
        };
        let has_type = |t: &str| {
            it.get("types")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().any(|x| x.as_str() == Some(t)))
                .unwrap_or(false)
        };
        if has_type("gun") {
            weapons.push(Weapon {
                id: id.to_string(),
                cal: props
                    .get("caliber")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                e: num(props, "ergonomics"),
                rv: num(props, "recoilVertical"),
                rh: num(props, "recoilHorizontal"),
                slots: slots_of(props),
            });
        } else if has_type("mods") {
            let c: Vec<String> = it
                .get("conflictingItems")
                .and_then(|v| v.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|x| x.as_str())
                        .map(|x| x.to_string())
                        .collect()
                })
                .unwrap_or_default();
            mods.insert(
                id.to_string(),
                ModItem {
                    e: num(props, "ergonomics"),
                    rv: num(props, "recoilModifier"),
                    ac: num(props, "accuracyModifier"),
                    slots: slots_of(props),
                    c,
                },
            );
        }
    }
    weapons.sort_by(|a, b| a.id.cmp(&b.id));
    Dump {
        generated_at: now_iso(),
        weapons,
        mods,
    }
}

fn now_iso() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("{secs}")
}

/// 生成并写盘；返回 (枪数, 模块数, 字节数)
pub fn write_dump(data_root: &Path, items_root: &Value) -> Result<(usize, usize, usize), String> {
    let dump = build_dump(items_root);
    let text = serde_json::to_string(&dump).map_err(|e| e.to_string())?;
    let tmp = data_root.join("gunsmith-dump.json.tmp");
    std::fs::write(&tmp, &text).map_err(|e| format!("{} 写入失败：{e}", tmp.display()))?;
    std::fs::rename(&tmp, data_root.join("gunsmith-dump.json"))
        .map_err(|e| format!("gunsmith-dump.json 落盘失败：{e}"))?;
    invalidate();
    Ok((dump.weapons.len(), dump.mods.len(), text.len()))
}

// ---------------------------------------------------------------------------
// 经济索引（名字 / 图标 / 价格）
// ---------------------------------------------------------------------------

#[derive(Clone, Default)]
struct EconItem {
    name: String,
    short: String,
    en: String,
    icon: String,
    /// regular / pve / pvps 的跳蚤均价（没有就取当前价、基础价）
    p: [f64; 3],
}

struct Econ {
    items: HashMap<String, EconItem>,
}

fn dump_cell() -> &'static Mutex<Option<Arc<Dump>>> {
    static C: OnceLock<Mutex<Option<Arc<Dump>>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(None))
}

fn econ_cell() -> &'static Mutex<Option<Arc<Econ>>> {
    static C: OnceLock<Mutex<Option<Arc<Econ>>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(None))
}

/// 价格刷新后调用：dump 与名字/价格索引都要重读
pub fn invalidate() {
    if let Ok(mut g) = dump_cell().lock() {
        *g = None;
    }
    if let Ok(mut g) = econ_cell().lock() {
        *g = None;
    }
}

fn mode_idx(mode: &str) -> usize {
    match mode {
        "pve" => 1,
        "pvps" => 2,
        _ => 0,
    }
}

fn ensure_dump(data_root: &Path) -> Option<Arc<Dump>> {
    let cell = dump_cell();
    if let Ok(g) = cell.lock() {
        if let Some(d) = g.as_ref() {
            return Some(d.clone());
        }
    }
    let text = std::fs::read_to_string(data_root.join("gunsmith-dump.json")).ok()?;
    let dump: Dump = serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
    let arc = Arc::new(dump);
    if let Ok(mut g) = cell.lock() {
        *g = Some(arc.clone());
    }
    Some(arc)
}

fn load_econ(data_root: &Path) -> Econ {
    let mut items: HashMap<String, EconItem> = HashMap::new();
    if let Ok(text) = std::fs::read_to_string(data_root.join("economy-dump.json")) {
        if let Ok(root) = serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) {
            if let Some(arr) = root.get("items").and_then(|v| v.as_array()) {
                for it in arr {
                    let id = it.get("id").and_then(|v| v.as_str()).unwrap_or("");
                    if id.is_empty() {
                        continue;
                    }
                    let mut p = [0.0f64; 3];
                    for (i, m) in ["regular", "pve", "pvps"].iter().enumerate() {
                        let q = it.get("p").and_then(|x| x.get(m));
                        p[i] = ["avg", "last", "base"]
                            .iter()
                            .find_map(|k| q.and_then(|q| q.get(*k)).and_then(|v| v.as_f64()))
                            .filter(|v| *v > 0.0)
                            .unwrap_or(0.0);
                    }
                    items.insert(
                        id.to_string(),
                        EconItem {
                            name: it
                                .get("name")
                                .and_then(|v| v.as_str())
                                .unwrap_or(id)
                                .to_string(),
                            short: it
                                .get("short")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string(),
                            en: it
                                .get("nameEn")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string(),
                            icon: it
                                .get("icon")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string(),
                            p,
                        },
                    );
                }
            }
        }
    }
    let econ = Econ { items };
    if let Ok(mut g) = econ_cell().lock() {
        *g = Some(Arc::new(Econ {
            items: econ.items.clone(),
        }));
    }
    econ
}

/// 取索引（带缓存）；文件不存在时是空表，界面按"没有名字/没有价"渲染
fn econ_cached(data_root: &Path) -> Arc<Econ> {
    let cell = econ_cell();
    if let Ok(g) = cell.lock() {
        if let Some(e) = g.as_ref() {
            return e.clone();
        }
    }
    load_econ(data_root);
    if let Ok(g) = cell.lock() {
        if let Some(e) = g.as_ref() {
            return e.clone();
        }
    }
    Arc::new(Econ {
        items: HashMap::new(),
    })
}

impl Econ {
    fn get(&self, id: &str) -> Option<&EconItem> {
        self.items.get(id)
    }
    fn price(&self, id: &str, mode: usize) -> f64 {
        self.items.get(id).map(|e| e.p[mode]).unwrap_or(0.0)
    }
    fn name(&self, id: &str) -> String {
        self.items
            .get(id)
            .map(|e| e.name.clone())
            .unwrap_or_else(|| id.to_string())
    }
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

fn round0(v: f64) -> f64 {
    v.round()
}

// ---------------------------------------------------------------------------
// 选件：按目标函数在槽位树里挑
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
struct Obj {
    key: &'static str,
    label: &'static str,
    tip: &'static str,
    /// 后坐力收益权重（每 -1% 后坐力记多少分）
    wr: f64,
    /// 人机权重（每点人机记多少分）
    we: f64,
    /// 价格惩罚权重（每 1 万卢布扣多少分）
    wp: f64,
}

const OBJS: [Obj; 3] = [
    Obj {
        key: "recoil",
        label: "满改 · 后坐力优先",
        tip: "满配、只压后坐力：允许牺牲人机和价格",
        wr: 100.0,
        we: 0.15,
        wp: 0.0,
    },
    Obj {
        key: "ergo",
        label: "满改 · 人机优先",
        tip: "满配、优先人机工效：开镜和移动瞄准更快",
        wr: 8.0,
        we: 1.0,
        wp: 0.0,
    },
    Obj {
        key: "value",
        label: "性价比",
        tip: "只装划算的件：又贵又不顶用的直接跳过（按跳蚤均价估）",
        wr: 100.0,
        we: 0.15,
        wp: 1.0,
    },
];

#[derive(Clone)]
struct Node {
    slot: String,
    req: bool,
    id: String,
    rv: f64,
    ac: f64,
    ergo: f64,
    price: f64,
    kids: Vec<Node>,
}

fn node_score(obj: &Obj, rv: f64, ergo: f64, price: f64) -> f64 {
    let mult = (1.0 + rv).max(1e-4);
    obj.wr * (-mult.ln()) + obj.we * ergo - obj.wp * (price / 10000.0)
}

fn tree_score(obj: &Obj, nodes: &[Node]) -> f64 {
    nodes
        .iter()
        .map(|n| node_score(obj, n.rv, n.ergo, n.price) + tree_score(obj, &n.kids))
        .sum()
}

struct Ctx<'a> {
    dump: &'a Dump,
    econ: &'a Econ,
    obj: Obj,
    mode: usize,
}

impl<'a> Ctx<'a> {
    fn conflicts(&self, a: &str, b: &str) -> bool {
        self.dump
            .mods
            .get(a)
            .map(|m| m.c.iter().any(|x| x == b))
            .unwrap_or(false)
            || self
                .dump
                .mods
                .get(b)
                .map(|m| m.c.iter().any(|x| x == a))
                .unwrap_or(false)
    }

    /// 装上 id 这件模块，并把它的子槽位填满；返回子树（slot 由 main loop 补）
    fn expand(&self, id: &str, used: &mut Vec<String>, depth: usize) -> Node {
        used.push(id.to_string());
        let m = self.dump.mods.get(id);
        let (rv, ac, ergo) = m.map(|x| (x.rv, x.ac, x.e)).unwrap_or((0.0, 0.0, 0.0));
        let mut kids = Vec::new();
        if depth < MAX_DEPTH {
            if let Some(m) = m {
                for s in &m.slots {
                    if let Some(n) = self.best(s, used, depth + 1) {
                        kids.push(n);
                    }
                }
            }
        }
        Node {
            slot: String::new(),
            req: false,
            id: id.to_string(),
            rv,
            ac,
            ergo,
            price: self.econ.price(id, self.mode),
            kids,
        }
    }

    /// 给一个槽位挑最优模块：必装槽没得选，可选槽分数为负就不装
    fn best(&self, slot: &Slot, used: &mut Vec<String>, depth: usize) -> Option<Node> {
        // 可选槽里的弹匣不自动挑（容量/价格是个人习惯）；14 把枪的弹匣是必装槽，那还是得选一个
        if !slot.req && AUTO_SKIP_SLOTS.contains(&slot.n.as_str()) {
            return None;
        }
        let mut best_id: Option<String> = None;
        let mut best_sc = f64::NEG_INFINITY;
        let mut best_ben = f64::NEG_INFINITY;
        let mut best_price = f64::INFINITY;
        for id in &slot.allow {
            let Some(m) = self.dump.mods.get(id) else {
                continue;
            };
            if used.iter().any(|u| u == id) {
                continue;
            }
            if used.iter().any(|u| self.conflicts(id, u)) {
                continue;
            }
            let mut scratch = used.clone();
            let mut node = self.expand(id, &mut scratch, depth);
            node.slot = slot.n.clone();
            let sc = tree_score(&self.obj, std::slice::from_ref(&node));
            let ben = -(1.0 + m.rv).max(1e-4).ln();
            let better = sc > best_sc + 1e-9
                || ((sc - best_sc).abs() <= 1e-9
                    && (ben > best_ben + 1e-12
                        || ((ben - best_ben).abs() <= 1e-12 && node.price < best_price)));
            if better {
                best_id = Some(id.clone());
                best_sc = sc;
                best_ben = ben;
                best_price = node.price;
            }
        }
        let id = best_id?;
        if !slot.req && best_sc <= 0.0 {
            return None;
        }
        let mut node = self.expand(&id, used, depth);
        node.slot = slot.n.clone();
        node.req = slot.req;
        Some(node)
    }
}

fn build_tree(dump: &Dump, econ: &Econ, w: &Weapon, obj: Obj, mode: usize) -> Vec<Node> {
    let ctx = Ctx {
        dump,
        econ,
        obj,
        mode,
    };
    let mut used = vec![w.id.clone()];
    let mut out = Vec::new();
    for s in &w.slots {
        if let Some(n) = ctx.best(s, &mut used, 1) {
            out.push(n);
        }
    }
    out
}

/// (垂直后坐力, 水平后坐力, 人机, 总价, 件数)
fn totals(w: &Weapon, tree: &[Node]) -> (f64, f64, f64, f64, usize) {
    fn walk(nodes: &[Node], mult: &mut f64, ergo: &mut f64, price: &mut f64, count: &mut usize) {
        for n in nodes {
            *mult *= (1.0 + n.rv).max(0.0);
            *ergo += n.ergo;
            *price += n.price;
            *count += 1;
            walk(&n.kids, mult, ergo, price, count);
        }
    }
    let mut mult = 1.0;
    let mut ergo = 0.0;
    let mut price = 0.0;
    let mut count = 0;
    walk(tree, &mut mult, &mut ergo, &mut price, &mut count);
    (
        round1(w.rv * mult),
        round1(w.rh * mult),
        round1((w.e + ergo).max(0.0)),
        round0(price),
        count,
    )
}

fn node_json(n: &Node, econ: &Econ) -> Value {
    let it = econ.get(&n.id);
    json!({
        "slot": n.slot,
        "slotName": slot_zh(&n.slot),
        "req": n.req,
        "id": n.id,
        "name": it.map(|e| e.name.clone()).unwrap_or_else(|| n.id.clone()),
        "short": it.map(|e| e.short.clone()).unwrap_or_default(),
        "icon": it.map(|e| e.icon.clone()).unwrap_or_default(),
        "price": round0(n.price),
        "recoilPct": round1(n.rv * 100.0),
        "accuracyPct": round1(n.ac * 100.0),
        "ergo": round1(n.ergo),
        "kids": n.kids.iter().map(|k| node_json(k, econ)).collect::<Vec<Value>>(),
    })
}

fn steps_json(nodes: &[Node], depth: usize, econ: &Econ, out: &mut Vec<Value>) {
    for n in nodes {
        out.push(json!({
            "i": out.len() + 1,
            "depth": depth,
            "slotName": slot_zh(&n.slot),
            "name": econ.name(&n.id),
            "icon": econ.get(&n.id).map(|e| e.icon.clone()).unwrap_or_default(),
        }));
        steps_json(&n.kids, depth + 1, econ, out);
    }
}

/// 枪械的基础信息（搜索列表和详情共用）
fn weapon_json(w: &Weapon, econ: &Econ, mode: usize) -> Value {
    let it = econ.get(&w.id);
    json!({
        "id": w.id,
        "name": it.map(|e| e.name.clone()).unwrap_or_else(|| w.id.clone()),
        "nameEn": it.map(|e| e.en.clone()).unwrap_or_default(),
        "short": it.map(|e| e.short.clone()).unwrap_or_default(),
        "icon": it.map(|e| e.icon.clone()).unwrap_or_default(),
        "caliber": w.cal,
        "caliberText": caliber_zh(&w.cal),
        "ergo": round1(w.e),
        "recoilV": round1(w.rv),
        "recoilH": round1(w.rh),
        "price": round0(econ.price(&w.id, mode)),
    })
}

// ---------------------------------------------------------------------------
// 对外命令
// ---------------------------------------------------------------------------

const MAX_RESULTS: usize = 300;

fn norm(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// `gunsmith:search`：按中文名 / 英文名 / 短名找枪
pub fn search(data_root: &Path, mode: &str, query: &str) -> Value {
    let idx = mode_idx(mode);
    let Some(dump) = ensure_dump(data_root) else {
        return json!({
            "weapons": [],
            "total": 0,
            "hint": "还没有改枪数据：联网刷新一次价格（设置页「刷新数据」）会自动生成，或用 --gunsmith-build 手动生成",
        });
    };
    let econ = econ_cached(data_root);
    let q = norm(query);
    let mut hits: Vec<(usize, usize, Value)> = Vec::new();
    for w in &dump.weapons {
        let it = econ.get(&w.id);
        let name = it.map(|e| e.name.clone()).unwrap_or_else(|| w.id.clone());
        let short = it.map(|e| e.short.clone()).unwrap_or_default();
        let en = it.map(|e| e.en.clone()).unwrap_or_default();
        let short_n = norm(&short);
        let name_n = norm(&name);
        let en_n = norm(&en);
        let rank = if q.is_empty() {
            Some(0)
        } else if short_n == q || name_n == q || en_n == q {
            Some(0)
        } else if short_n.starts_with(&q) || name_n.starts_with(&q) || en_n.starts_with(&q) {
            Some(1)
        } else if name_n.contains(&q) || en_n.contains(&q) || short_n.contains(&q) {
            Some(2)
        } else {
            None
        };
        if let Some(r) = rank {
            hits.push((r, name.chars().count(), weapon_json(w, &econ, idx)));
        }
    }
    hits.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)).then_with(|| {
        a.2.get("name").and_then(|v| v.as_str()).unwrap_or("").cmp(
            b.2.get("name").and_then(|v| v.as_str()).unwrap_or(""),
        )
    }));
    let total = hits.len();
    let list: Vec<Value> = hits.into_iter().take(MAX_RESULTS).map(|(_, _, v)| v).collect();
    json!({
        "weapons": list,
        "total": total,
        "totalAll": dump.weapons.len(),
        "generatedAt": dump.generated_at,
    })
}

/// `gunsmith:build`：给一把枪算三套方案 + 安装树
pub fn build(data_root: &Path, mode: &str, weapon_id: &str) -> Value {
    let idx = mode_idx(mode);
    let Some(dump) = ensure_dump(data_root) else {
        return json!({ "error": "还没有改枪数据：联网刷新一次价格会自动生成" });
    };
    let Some(w) = dump.weapons.iter().find(|w| w.id == weapon_id) else {
        return json!({ "error": format!("找不到这把枪：{weapon_id}") });
    };
    let econ = econ_cached(data_root);
    let mut builds: Vec<Value> = Vec::new();
    for obj in OBJS {
        let tree = build_tree(&dump, &econ, w, obj, idx);
        let (rv, rh, ergo, price, count) = totals(w, &tree);
        let mut steps: Vec<Value> = Vec::new();
        steps_json(&tree, 0, &econ, &mut steps);
        let base = totals(w, &[]);
        builds.push(json!({
            "key": obj.key,
            "label": obj.label,
            "tip": obj.tip,
            "recoilV": rv,
            "recoilH": rh,
            "ergo": ergo,
            "price": price,
            "count": count,
            "recoilDelta": round1(rv - base.0),
            "ergoDelta": round1(ergo - base.2),
            "tree": tree.iter().map(|n| node_json(n, &econ)).collect::<Vec<Value>>(),
            "steps": steps,
        }));
    }
    json!({
        "weapon": weapon_json(w, &econ, idx),
        "builds": builds,
        "mode": mode,
        "note": "方案按槽位树自动计算（不是官方预设）：后坐力按模块系数连乘、人机按点数累加，和游戏内数值略有差异",
    })
}

/// `gunsmith:open`：开改枪指南窗口
pub fn open(app: &AppHandle) -> bool {
    if let Some(w) = app.get_webview_window("gunsmith") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
        return true;
    }
    let built = WebviewWindowBuilder::new(app, "gunsmith", WebviewUrl::App("gunsmith.html".into()))
        .title("改枪指南")
        .inner_size(1180.0, 840.0)
        .min_inner_size(960.0, 620.0)
        .build();
    match built {
        Ok(w) => {
            let _ = w.set_focus();
            true
        }
        Err(e) => {
            eprintln!("[gunsmith] 建窗失败：{e}");
            false
        }
    }
}

// ---------------------------------------------------------------------------
// 命令行（不开 GUI 的冒烟测试 / 数据重建）
// ---------------------------------------------------------------------------

const ITEMS_URL: &str = "https://json.tarkov.dev/regular/items";

/// `--gunsmith-build [本地 json 路径 | URL]`：重建 gunsmith-dump.json
pub fn cli_build(source: Option<&str>) -> i32 {
    let data_root = crate::paths::data_root();
    let src = source.unwrap_or(ITEMS_URL).to_string();
    let raw = if Path::new(&src).is_file() {
        println!("[gunsmith] 读本地文件 {src}");
        std::fs::read_to_string(&src).map_err(|e| e.to_string())
    } else {
        println!("[gunsmith] 拉取 {src}（约 17 MB，可能要十几秒）…");
        reqwest::blocking::Client::builder()
            .timeout(std::time::Duration::from_secs(300))
            .user_agent("AquaMap/2.6 (+https://github.com/Watermiao1/Aquamap)")
            .build()
            .map_err(|e| e.to_string())
            .and_then(|c| {
                c.get(&src)
                    .send()
                    .map_err(|e| e.to_string())
                    .and_then(|r| {
                        if !r.status().is_success() {
                            return Err(format!("HTTP {}", r.status().as_u16()));
                        }
                        r.text().map_err(|e| e.to_string())
                    })
            })
    };
    let Ok(raw) = raw else {
        eprintln!("[gunsmith] 读 items 失败：{}", raw.unwrap_err());
        return 1;
    };
    let root: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("[gunsmith] 解析 items 失败：{e}");
            return 1;
        }
    };
    let root = root.get("data").cloned().unwrap_or(root);
    match write_dump(&data_root, &root) {
        Ok((nw, nm, bytes)) => {
            println!(
                "[gunsmith] 已写入 {}（枪 {nw} 把 / 模块 {nm} 个 / {} KB）",
                data_root.join("gunsmith-dump.json").display(),
                bytes / 1024
            );
            0
        }
        Err(e) => {
            eprintln!("[gunsmith] 写入失败：{e}");
            1
        }
    }
}

/// `--gunsmith-test <枪名> [mode]`：不开 GUI 走一遍搜索 + 三套方案
pub fn cli_test(query: &str, mode: &str) -> i32 {
    let data_root = crate::paths::data_root();
    let res = search(&data_root, mode, query);
    if let Some(hint) = res.get("hint").and_then(|v| v.as_str()) {
        eprintln!("[gunsmith] {hint}");
        return 2;
    }
    let list = res.get("weapons").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    println!(
        "[gunsmith] 搜「{query}」命中 {} 把（共 {} 把）",
        res.get("total").and_then(|v| v.as_u64()).unwrap_or(0),
        res.get("totalAll").and_then(|v| v.as_u64()).unwrap_or(0)
    );
    let Some(first) = list.first() else {
        println!("[gunsmith] 没有匹配");
        return 2;
    };
    let id = first.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let name = first.get("name").and_then(|v| v.as_str()).unwrap_or("");
    println!(
        "  选中：{name}（{id}，{}）后坐力 {}/{} 人机 {}",
        first.get("caliberText").and_then(|v| v.as_str()).unwrap_or(""),
        first.get("recoilV").map(|v| v.to_string()).unwrap_or_default(),
        first.get("recoilH").map(|v| v.to_string()).unwrap_or_default(),
        first.get("ergo").map(|v| v.to_string()).unwrap_or_default(),
    );
    let detail = build(&data_root, mode, id);
    if let Some(err) = detail.get("error").and_then(|v| v.as_str()) {
        eprintln!("[gunsmith] {err}");
        return 2;
    }
    for b in detail.get("builds").and_then(|v| v.as_array()).cloned().unwrap_or_default() {
        println!(
            "\n== {} == 后坐力 {}/{} 人机 {} 总价 {} 卢布 {} 件",
            b.get("label").and_then(|v| v.as_str()).unwrap_or(""),
            b.get("recoilV").map(|v| v.to_string()).unwrap_or_default(),
            b.get("recoilH").map(|v| v.to_string()).unwrap_or_default(),
            b.get("ergo").map(|v| v.to_string()).unwrap_or_default(),
            b.get("price").map(|v| v.to_string()).unwrap_or_default(),
            b.get("count").map(|v| v.to_string()).unwrap_or_default(),
        );
        for s in b.get("steps").and_then(|v| v.as_array()).cloned().unwrap_or_default() {
            let depth = s.get("depth").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            println!(
                "  {:>2}. {}{} · {}",
                s.get("i").and_then(|v| v.as_u64()).unwrap_or(0),
                "  ".repeat(depth),
                s.get("slotName").and_then(|v| v.as_str()).unwrap_or(""),
                s.get("name").and_then(|v| v.as_str()).unwrap_or(""),
            );
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture_items() -> Value {
        json!({
            "items": {
                "gun1": {
                    "id": "gun1",
                    "types": ["gun"],
                    "properties": {
                        "caliber": "Caliber545x39",
                        "ergonomics": 50,
                        "recoilVertical": 100,
                        "recoilHorizontal": 300,
                        "slots": [
                            {"name": "MOD_HANDGUARD", "required": true,
                             "filters": {"allowedItems": ["hg_good", "hg_cheap"]}},
                            {"name": "MOD_MUZZLE", "required": false,
                             "filters": {"allowedItems": ["mz_good", "mz_cheap"]}},
                            {"name": "MOD_TACTICAL", "required": false,
                             "filters": {"allowedItems": []}}
                        ]
                    }
                },
                "hg_good": {
                    "id": "hg_good", "types": ["mods"],
                    "properties": {"ergonomics": 10, "recoilModifier": -0.10, "accuracyModifier": 0,
                        "slots": [{"name": "MOD_MUZZLE", "required": false,
                                   "filters": {"allowedItems": ["mz_child"]}}]}
                },
                "hg_cheap": {
                    "id": "hg_cheap", "types": ["mods"],
                    "properties": {"ergonomics": 2, "recoilModifier": -0.02, "accuracyModifier": 0}
                },
                "mz_good": {
                    "id": "mz_good", "types": ["mods"],
                    "properties": {"ergonomics": -2, "recoilModifier": -0.08, "accuracyModifier": 0}
                },
                "mz_cheap": {
                    "id": "mz_cheap", "types": ["mods"],
                    "properties": {"ergonomics": 0, "recoilModifier": -0.01, "accuracyModifier": 0}
                },
                "mz_child": {
                    "id": "mz_child", "types": ["mods"],
                    "properties": {"ergonomics": 0, "recoilModifier": -0.04, "accuracyModifier": 0}
                }
            }
        })
    }

    fn fixture_econ_prices(over: &[(&str, f64)]) -> Econ {
        let mut items = HashMap::new();
        for (id, price) in [
            ("gun1", 20000.0),
            ("hg_good", 30000.0),
            ("hg_cheap", 3000.0),
            ("mz_good", 12000.0),
            ("mz_cheap", 500.0),
            ("mz_child", 800.0),
        ] {
            let price = over
                .iter()
                .find(|(k, _)| *k == id)
                .map(|(_, v)| *v)
                .unwrap_or(price);
            items.insert(
                id.to_string(),
                EconItem {
                    name: id.to_string(),
                    short: id.to_string(),
                    en: id.to_string(),
                    icon: format!("{id}-icon.webp"),
                    p: [price, price, price],
                },
            );
        }
        Econ { items }
    }

    fn fixture_econ() -> Econ {
        fixture_econ_prices(&[])
    }

    #[test]
    fn dump_keeps_only_usable_slots() {
        let dump = build_dump(&fixture_items());
        assert_eq!(dump.weapons.len(), 1);
        assert_eq!(dump.mods.len(), 5);
        let w = &dump.weapons[0];
        // MOD_TACTICAL 没有可选件 -> 丢掉
        assert_eq!(w.slots.len(), 2);
        assert!(w.slots[0].req);
        assert_eq!(slot_zh("MOD_MUZZLE"), "枪口");
        assert_eq!(caliber_zh("Caliber545x39"), "5.45x39");
        assert_eq!(caliber_zh(""), "");
    }

    #[test]
    fn recoil_objective_takes_the_biggest_reduction() {
        let dump = build_dump(&fixture_items());
        let econ = fixture_econ();
        let w = &dump.weapons[0];
        let tree = build_tree(&dump, &econ, w, OBJS[0], 0);
        // 必装的护木选 hg_good（-10%），枪口选 mz_good（-8%），且 hg_good 上还能再挂 mz_child
        let ids: Vec<&str> = tree.iter().map(|n| n.id.as_str()).collect();
        assert_eq!(ids, vec!["hg_good", "mz_good"]);
        assert_eq!(tree[0].kids.len(), 1);
        assert_eq!(tree[0].kids[0].id, "mz_child");
        let (rv, rh, ergo, price, count) = totals(w, &tree);
        // 100 * 0.90 * 0.92 * 0.96
        assert!((rv - 79.5).abs() < 0.2, "{rv}");
        assert!((rh - 238.5).abs() < 1.0, "{rh}");
        assert!((ergo - 58.0).abs() < 0.01, "{ergo}");
        assert!((price - 42800.0).abs() < 0.01, "{price}");
        assert_eq!(count, 3);
    }

    #[test]
    fn value_objective_drops_the_overpriced_handguard() {
        let dump = build_dump(&fixture_items());
        // hg_good 涨价到 30 万：性价比方案改用 hg_cheap（几乎一样的压后坐力，便宜两个数量级）
        let econ = fixture_econ_prices(&[("hg_good", 300000.0)]);
        let w = &dump.weapons[0];
        let tree = build_tree(&dump, &econ, w, OBJS[2], 0);
        let ids: Vec<&str> = tree.iter().map(|n| n.id.as_str()).collect();
        assert_eq!(ids, vec!["hg_cheap", "mz_good"]);
        let (_, _, _, price, count) = totals(w, &tree);
        assert!((price - 15000.0).abs() < 0.01, "{price}");
        assert_eq!(count, 2);
    }

    #[test]
    fn conflicts_block_a_module() {
        let mut dump = build_dump(&fixture_items());
        dump.mods.get_mut("mz_child").unwrap().c = vec!["mz_good".to_string()];
        let econ = fixture_econ();
        let w = &dump.weapons[0];
        let tree = build_tree(&dump, &econ, w, OBJS[0], 0);
        // 护木先装（数据顺序），它挂在子槽里的 mz_child 和 mz_good 冲突 -> 枪口只能选 mz_cheap
        let ids: Vec<&str> = tree.iter().map(|n| n.id.as_str()).collect();
        assert_eq!(ids, vec!["hg_good", "mz_cheap"]);
        assert_eq!(tree[0].kids.len(), 1);
        assert_eq!(tree[0].kids[0].id, "mz_child");
    }

    #[test]
    fn search_ranks_short_names_first() {
        let dir = std::env::temp_dir().join("aq-gunsmith-search");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        write_dump(&dir, &fixture_items()).unwrap();
        // 没有 economy-dump：名字退回 id，但仍能搜到
        let res = search(&dir, "regular", "gun1");
        assert_eq!(res["total"], 1);
        assert_eq!(res["weapons"][0]["id"], "gun1");
        let all = search(&dir, "regular", "");
        assert_eq!(all["total"], 1);
        let detail = build(&dir, "regular", "gun1");
        assert_eq!(detail["builds"].as_array().unwrap().len(), 3);
        assert!(detail["builds"][0]["steps"].as_array().unwrap().len() >= 2);
        assert!(build(&dir, "regular", "nope")["error"].is_string());
    }
}
