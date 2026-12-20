//! maps-dump.json 的索引：地图列表、按 id/key 查 detail、按 raidCode 识图、本地瓦片扫描。
//!
//! 只做"查得到"这一层；渲染层自己 fetch maps-dump.json 拿完整 detail，
//! 所以这里不需要把 6MB 的 detail 复制一份发过去。

use crate::parse;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// 原站固定的卫星图层级
const SATELLITE_ZOOM: &str = "3";

pub struct Maps {
    maps: Vec<Value>,
    by_id: HashMap<String, usize>,
    by_key: HashMap<String, usize>,
    tile_dirs: HashMap<String, Value>,
}

fn is_variant(detail: &Value) -> bool {
    detail
        .get("id")
        .and_then(|v| v.as_str())
        .map(|s| s.starts_with("halloween-"))
        .unwrap_or(false)
}

fn detail_id(m: &Value) -> String {
    m.get("detail")
        .and_then(|d| d.get("id"))
        .and_then(|v| v.as_str())
        .or_else(|| m.get("id").and_then(|v| v.as_str()))
        .unwrap_or("")
        .to_string()
}

fn detail_key(m: &Value) -> String {
    m.get("detail")
        .and_then(|d| d.get("key"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

/// 远端瓦片路径 -> data/tiles 下的相对目录
/// 例: .../assets/maps/labs_v4/1st/{z}/{x}/{y}.png -> "labs_v4/1st"
pub fn tile_base_of(tile_path: &str) -> Option<String> {
    if tile_path.is_empty() {
        return None;
    }
    let tag = "/assets/maps/";
    let mut tail = match tile_path.find(tag) {
        Some(i) => tile_path[i + tag.len()..].to_string(),
        None => {
            // 退化成"去掉协议头与行首斜杠"
            let t = match tile_path.find("://") {
                Some(i) => &tile_path[i + 3..],
                None => tile_path,
            };
            let t = match t.find('/') {
                Some(i) => &t[i..],
                None => t,
            };
            t.trim_start_matches('/').to_string()
        }
    };
    if let Some(j) = tail.find("/{z}") {
        tail.truncate(j);
    } else if let Some(i) = tail.rfind('/') {
        tail.truncate(i);
    }
    let dir = tail.trim_matches('/').to_string();
    if dir.is_empty() {
        None
    } else {
        Some(dir)
    }
}

/// 这张图本地已经下过哪些瓦片层：{ 远端 tilePath: 相对目录 }，一层都没有返回 None
fn local_tile_dirs(data_root: &Path, detail: &Value) -> Option<Value> {
    let mut wanted: Vec<String> = Vec::new();
    if let Some(tp) = detail.get("tilePath").and_then(|v| v.as_str()) {
        wanted.push(tp.to_string());
    }
    if let Some(layers) = detail.get("layers").and_then(|v| v.as_array()) {
        for l in layers {
            if let Some(tp) = l.get("tilePath").and_then(|v| v.as_str()) {
                wanted.push(tp.to_string());
            }
        }
    }
    let mut out = Map::new();
    for tp in wanted {
        let Some(rel) = tile_base_of(&tp) else { continue };
        if out.contains_key(&tp) {
            continue;
        }
        let dir = data_root.join("tiles").join(&rel).join(SATELLITE_ZOOM);
        if dir.is_dir() {
            out.insert(tp.clone(), json!(rel));
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(Value::Object(out))
    }
}

impl Maps {
    pub fn load(dump: &Path, data_root: &Path) -> Result<Maps, String> {
        let raw = std::fs::read_to_string(dump)
            .map_err(|e| format!("读不到 maps-dump.json（{}）：{e}", dump.display()))?;
        let raw = raw.trim_start_matches('\u{feff}');
        let parsed: Value = serde_json::from_str(raw)
            .map_err(|e| format!("maps-dump.json 解析失败：{e}"))?;
        let maps: Vec<Value> = parsed
            .get("maps")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let mut by_id: HashMap<String, usize> = HashMap::new();
        let mut by_key: HashMap<String, usize> = HashMap::new();
        let mut tile_dirs: HashMap<String, Value> = HashMap::new();
        // 两轮：先让主图抢 key，再让活动变体补空位（否则变体排前面就赢）
        for pass in 0..2 {
            for (i, m) in maps.iter().enumerate() {
                let Some(d) = m.get("detail").filter(|d| d.is_object()) else {
                    continue;
                };
                if (pass == 0) == is_variant(d) {
                    continue;
                }
                let id = detail_id(m);
                if !id.is_empty() {
                    by_id.insert(id.clone(), i);
                }
                let key = detail_key(m);
                if !key.is_empty() {
                    by_key.entry(key).or_insert(i);
                }
                if let Some(mid) = m.get("id").and_then(|v| v.as_str()) {
                    by_key.entry(mid.to_string()).or_insert(i);
                }
                if let Some(td) = local_tile_dirs(data_root, d) {
                    tile_dirs.insert(id, td);
                }
            }
        }
        Ok(Maps {
            maps,
            by_id,
            by_key,
            tile_dirs,
        })
    }

    pub fn len(&self) -> usize {
        self.maps.iter().filter(|m| m.get("detail").is_some()).count()
    }

    /// 原始 maps 数组（keys.rs 要按 detail.locks 建使用位置索引）
    pub fn raw_maps(&self) -> &[Value] {
        &self.maps
    }

    pub fn detail_by_id(&self, id: &str) -> Option<&Value> {
        self.by_id
            .get(id)
            .and_then(|i| self.maps[*i].get("detail"))
    }

    pub fn detail_by_key(&self, key: &str) -> Option<&Value> {
        self.by_key
            .get(key)
            .and_then(|i| self.maps[*i].get("detail"))
    }

    /// 日志识图的唯一入口：显式 id -> 主图 key（活动变体退回主图）
    pub fn by_raid_code(&self, code: &str) -> Option<&Value> {
        if let Some(id) = parse::raidcode_to_mapid(code) {
            if let Some(d) = self.detail_by_id(id) {
                if !is_variant(d) {
                    return Some(d);
                }
            }
        }
        let key = parse::raidcode_to_mapkey_ci(code)?;
        self.detail_by_key(key)
    }

    /// 下拉框 / 小地图列表用的精简结构（活动变体图不出现）
    pub fn list(&self) -> Value {
        let mut out: Vec<Value> = Vec::new();
        for m in &self.maps {
            let Some(d) = m.get("detail").filter(|d| d.is_object()) else {
                continue;
            };
            if is_variant(d) {
                continue;
            }
            let id = detail_id(m);
            let has_svg = d.get("svgPath").map(|v| !v.is_null()).unwrap_or(false)
                && d.get("svgLayer").map(|v| !v.is_null()).unwrap_or(false);
            let tiles = self
                .tile_dirs
                .get(&id)
                .cloned()
                .unwrap_or(Value::Null);
            let has_basemap = has_svg || !tiles.is_null();
            out.push(json!({
                "id": id,
                "key": d.get("key").cloned().unwrap_or(Value::Null),
                "name": d.get("name").cloned().unwrap_or(Value::Null),
                "hasSvg": has_svg,
                "tiles": tiles,
                "hasBasemap": has_basemap,
            }));
        }
        Value::Array(out)
    }
}

/// 直接读文件头里的 fetchedAt（不算整份解析）
pub fn read_fetched_at(dump: &Path) -> Option<String> {
    use std::io::Read;
    let mut f = std::fs::File::open(dump).ok()?;
    let mut buf = vec![0u8; 64 * 1024];
    let n = f.read(&mut buf).ok()?;
    let head = String::from_utf8_lossy(&buf[..n]).to_string();
    let re = regex::Regex::new(r#""fetchedAt"\s*:\s*"([^"]+)""#).ok()?;
    re.captures(&head).map(|c| c[1].to_string())
}

#[allow(dead_code)]
pub fn dump_path(data_root: &PathBuf) -> PathBuf {
    data_root.join("maps-dump.json")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tile_base_is_extracted() {
        assert_eq!(
            tile_base_of("https://cdn.example.com/assets/maps/labs_v4/1st/{z}/{x}/{y}.png")
                .as_deref(),
            Some("labs_v4/1st")
        );
        assert_eq!(
            tile_base_of("https://cdn.example.com/maps/foo/bar/{z}/{x}/{y}.png").as_deref(),
            Some("maps/foo/bar")
        );
        assert_eq!(tile_base_of(""), None);
    }
}
