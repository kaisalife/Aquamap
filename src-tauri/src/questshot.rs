//! 「截图添加任务」（对应 Electron 版 `src/quest-shot.js`、`src/quest-shot-rows.js`
//! 以及 `main.js` 里那一段会话管理）。
//!
//! 两种模式：
//!   - `character` = 角色→任务：状态永远是「进行中」，整块 OCR 认名字；
//!   - `trader`    = 商人→任务：状态藏在行底色里（白/棕/蓝/黑/暗红），按像素切行逐行 OCR。
//!
//! 截图来源是 `watch.rs` 的截图目录轮询：只要会话开着，任意新 PNG 都复制进来并生成缩略图
//! （任务界面截的图不一定带坐标，所以不能只收能解析出坐标的）。

use crate::ocr;
use crate::paths;
use crate::questmatch;
use crate::settings;
use crate::state::AppState;
use crate::watch;
use base64::Engine;
use image::imageops::FilterType;
use image::RgbImage;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Manager};

/// 分隔线/行间空隙的亮度上限（实测 RGB≈(2,2,2)）
pub const MIN_ROW_AVG: i32 = 12;
/// 选中行的亮度下限（实测 154；第二亮的棕行才 21，中间空得很）
pub const SELECTED_AVG: i32 = 90;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Class {
    /// 白色：选中的那条，状态要看右上角文字
    Selected,
    /// 棕色：正在做
    Active,
    /// 蓝色：已完成
    Done,
    /// 纯黑（中性深灰）：失败任务
    Failed,
    /// 暗红带锁：未解锁，不识别不改动
    Locked,
    /// 认不出
    Unknown,
    /// 行间分隔线
    Gap,
}

impl Class {
    pub fn as_str(&self) -> &'static str {
        match self {
            Class::Selected => "selected",
            Class::Active => "active",
            Class::Done => "done",
            Class::Failed => "failed",
            Class::Locked => "locked",
            Class::Unknown => "unknown",
            Class::Gap => "gap",
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Rect {
    pub x: i64,
    pub y: i64,
    pub w: i64,
    pub h: i64,
}

#[derive(Clone, Debug)]
pub struct Row {
    pub x: i64,
    pub y: i64,
    pub w: i64,
    pub h: i64,
    pub cls: Class,
    pub color: (i32, i32, i32),
}

fn median(mut nums: Vec<i32>) -> i32 {
    if nums.is_empty() {
        return 0;
    }
    nums.sort_unstable();
    let m = nums.len() >> 1;
    if nums.len() % 2 == 1 {
        nums[m]
    } else {
        (nums[m - 1] + nums[m]) / 2
    }
}

fn avg(c: (i32, i32, i32)) -> i32 {
    (c.0 + c.1 + c.2) / 3
}

/// 一个底色 -> 状态类（阈值对齐 Electron 版实测数据）
pub fn classify_color(r: i32, g: i32, b: i32) -> Class {
    let v = (r + g + b) / 3;
    if v <= MIN_ROW_AVG {
        return Class::Gap;
    }
    if v >= SELECTED_AVG {
        return Class::Selected;
    }
    let rb = r - b;
    if rb >= 12 {
        // 暖色再分两种：棕 = R>G>B（进行中），暗红 = G≈B（带锁未解锁，别碰）
        return if g - b >= 6 {
            Class::Active
        } else {
            Class::Locked
        };
    }
    if b - r >= 6 {
        return Class::Done;
    }
    // 中性深灰黑（实测 23,25,25）：按用户的口径就是"黑色 = 失败"
    if v < 45 && r.max(g).max(b) - r.min(g).min(b) <= 8 {
        return Class::Failed;
    }
    Class::Unknown
}

/// 取一行的底色（各通道取中位数；文字/图标只占少数像素，中位数天然滤掉）
pub fn scanline_color(img: &RgbImage, y: u32, x0: u32, x1: u32) -> (i32, i32, i32) {
    let (w, h) = img.dimensions();
    if y >= h || x0 >= x1 || x0 >= w {
        return (0, 0, 0);
    }
    let x1 = x1.min(w);
    let step = (((x1 - x0) / 48).max(1)) as usize;
    let mut rs = Vec::new();
    let mut gs = Vec::new();
    let mut bs = Vec::new();
    let mut x = x0;
    while x < x1 {
        let p = img.get_pixel(x, y);
        rs.push(p[0] as i32);
        gs.push(p[1] as i32);
        bs.push(p[2] as i32);
        x += step as u32;
    }
    (median(rs), median(gs), median(bs))
}

/// 从整张图里切出任务行（从上到下）
pub fn detect_rows(img: &RgbImage, area: Rect) -> Vec<Row> {
    let (w, h) = img.dimensions();
    let (w_i, h_i) = (w as i64, h as i64);
    let x = area.x.clamp(0, (w_i - 1).max(0));
    let y = area.y.clamp(0, (h_i - 1).max(0));
    let bw = area.w.max(1).min(w_i - x);
    let bh = area.h.max(1).min(h_i - y);
    // 采样带避开最左边的图标列和最右边的边框/进度条
    let sx0 = x + (bw as f64 * 0.05).round() as i64;
    let sx1 = (sx0 + 2).max((x as f64 + bw as f64 * 0.92).round() as i64).min(w_i);
    let min_h = (h_i as f64 * 0.018).round() as i64;
    let min_h = min_h.max(12);

    struct Run {
        top: i64,
        bottom: i64,
        colors: Vec<(i32, i32, i32)>,
    }
    let mut runs: Vec<Run> = Vec::new();
    let mut cur: Option<Run> = None;
    for yy in y..(y + bh) {
        let c = scanline_color(img, yy as u32, sx0.max(0) as u32, sx1.max(0) as u32);
        if avg(c) > MIN_ROW_AVG {
            match cur.as_mut() {
                Some(run) => {
                    run.bottom = yy;
                    run.colors.push(c);
                }
                None => {
                    cur = Some(Run {
                        top: yy,
                        bottom: yy,
                        colors: vec![c],
                    })
                }
            }
        } else if let Some(run) = cur.take() {
            runs.push(run);
        }
    }
    if let Some(run) = cur.take() {
        runs.push(run);
    }

    // 分隔线偶尔会被高亮吃掉，造成两行粘成一条超高带。用"其它带的中位高度"劈开。
    let mut heights: Vec<i64> = runs
        .iter()
        .map(|r| r.bottom - r.top + 1)
        .filter(|v| *v >= min_h)
        .collect();
    heights.sort_unstable();
    let typical = if heights.is_empty() {
        0
    } else {
        heights[heights.len() >> 1]
    };

    let mut out: Vec<Row> = Vec::new();
    for run in runs {
        let height = run.bottom - run.top + 1;
        if height < min_h {
            continue;
        }
        let pieces = if typical > 0 && (height as f64) > typical as f64 * 1.6 {
            (height as f64 / typical as f64).round() as i64
        } else {
            1
        };
        let pieces = pieces.max(1);
        for k in 0..pieces {
            let top = run.top + (height as f64 * k as f64 / pieces as f64).round() as i64;
            let bottom = if k == pieces - 1 {
                run.bottom
            } else {
                run.top + (height as f64 * (k + 1) as f64 / pieces as f64).round() as i64 - 1
            };
            let span = bottom - top;
            let from = (span as f64 * 0.2).floor() as i64;
            let to = (from + 1).max(span - (span as f64 * 0.2).floor() as i64);
            let start = (top - run.top + from).max(0) as usize;
            let end = ((top - run.top + to).max(0) as usize).min(run.colors.len());
            let colors: Vec<(i32, i32, i32)> = if start < end {
                run.colors[start..end].to_vec()
            } else {
                run.colors.clone()
            };
            let color = (
                median(colors.iter().map(|c| c.0).collect()),
                median(colors.iter().map(|c| c.1).collect()),
                median(colors.iter().map(|c| c.2).collect()),
            );
            out.push(Row {
                x,
                y: top,
                w: bw,
                h: bottom - top + 1,
                cls: classify_color(color.0, color.1, color.2),
                color,
            });
        }
    }
    out
}

/// 角色任务页那一块（按屏幕比例，不写死像素）
pub fn quest_list_box(width: i64, height: i64) -> Rect {
    let w = width.max(1);
    let h = height.max(1);
    Rect {
        x: 0,
        y: (h as f64 * 0.25).round() as i64,
        w: (w as f64 * 0.34).round() as i64,
        h: (h as f64 * 0.64).round() as i64,
    }
}

/// 商人页左侧任务列表
pub fn trader_list_box(width: i64, height: i64) -> Rect {
    let w = width.max(1);
    let h = height.max(1);
    Rect {
        x: 0,
        y: (h as f64 * 0.335).round() as i64,
        w: (w as f64 * 0.29).round() as i64,
        h: (h as f64 * 0.63).round() as i64,
    }
}

/// 右上角那条状态徽标（"任意地点 完成"里的"完成"）
pub fn trader_status_box(width: i64, height: i64) -> Rect {
    let w = width.max(1);
    let h = height.max(1);
    Rect {
        x: (w as f64 * 0.80).round() as i64,
        y: (h as f64 * 0.215).round() as i64,
        w: (w as f64 * 0.19).round() as i64,
        h: (h as f64 * 0.06).round() as i64,
    }
}

/// 一行 OCR 出来的字 -> 状态词（只认右上角徽标那一小块）
pub fn status_from_badge(text: &str) -> &'static str {
    let s: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    if s.is_empty() {
        return "";
    }
    if s.contains("未完成") || s.contains("进行中") || s.contains("已接受") || s.contains("进行") {
        return "active";
    }
    if s.contains("失败") {
        return "failed";
    }
    if s.contains("完成") {
        return "done";
    }
    ""
}

/// 状态类 -> 应用状态。selected 要等右上角徽标；locked / unknown 一律不动
pub fn status_of_class(cls: Class) -> &'static str {
    match cls {
        Class::Active => "active",
        Class::Done => "done",
        Class::Failed => "failed",
        _ => "",
    }
}

// ---------------------------------------------------------------------------
// 会话（对齐 main.js 的 questShot 全局对象）
// ---------------------------------------------------------------------------

struct FileEntry {
    name: String,
    path: PathBuf,
    thumb: String,
    w: u32,
    h: u32,
    at: i64,
}

struct Session {
    dir: PathBuf,
    mode: String,
    files: Vec<FileEntry>,
}

static SESSION: Mutex<Option<Session>> = Mutex::new(None);
static BUSY: AtomicBool = AtomicBool::new(false);
static SEQ: AtomicU64 = AtomicU64::new(0);

/// 识别期间为真：PaddleOCR 是单进程串行服务，查价必须让路
pub fn busy() -> bool {
    BUSY.load(Ordering::SeqCst)
}

fn temp_root() -> PathBuf {
    let base = std::env::var("ProgramData").unwrap_or_else(|_| r"C:\ProgramData".into());
    let cand = Path::new(&base).join("AquaMap").join("quest-shot");
    if cand.to_string_lossy().is_ascii() {
        cand
    } else {
        PathBuf::from(r"C:\AquaMapCache\quest-shot")
    }
}

fn snapshot() -> Value {
    let guard = SESSION.lock().unwrap();
    let (mode, files) = match guard.as_ref() {
        Some(s) => (
            s.mode.clone(),
            s.files
                .iter()
                .map(|f| {
                    json!({
                        "name": f.name,
                        "thumb": f.thumb,
                        "w": f.w,
                        "h": f.h,
                        "at": f.at,
                    })
                })
                .collect::<Vec<_>>(),
        ),
        None => ("character".to_string(), Vec::new()),
    };
    json!({
        "active": guard.is_some(),
        "limit": 0,          // 0 = 不限张数
        "mode": mode,
        "files": files,
    })
}

fn cleanup(dir: &Path) {
    let _ = std::fs::remove_dir_all(dir);
}

/// 开一轮：建临时目录，之后每来一张新截图就复制进去
pub fn start(app: &AppHandle, mode: &str) -> Value {
    let _ = app;
    let mut guard = SESSION.lock().unwrap();
    if let Some(old) = guard.take() {
        cleanup(&old.dir);
    }
    let seq = SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    let id = format!("{}-{seq}", watch::now_ms());
    let dir = temp_root().join(&id);
    if let Err(e) = std::fs::create_dir_all(&dir) {
        eprintln!("[quest-shot] 建临时目录失败：{e}");
    }
    let m = if mode == "trader" { "trader" } else { "character" };
    *guard = Some(Session {
        dir,
        mode: m.to_string(),
        files: Vec::new(),
    });
    eprintln!("[quest-shot] 开始收集截图（{m}，不限张数）");
    drop(guard);
    snapshot()
}

/// 关一轮：删临时目录；开了「自动删除截图」的话，游戏截图目录里的原图也删掉
pub fn stop(app: &AppHandle) -> Value {
    // 识别中不许删：正在逐张读这些文件
    if busy() {
        return snapshot();
    }
    let st = app.state::<AppState>();
    let (auto_delete, shots_dir) = {
        let cfg = st.settings.lock().unwrap();
        (
            settings::b(&cfg, "autoDeleteScreenshots", true),
            settings::s(&cfg, "screenshotsPath").to_string(),
        )
    };
    let mut guard = SESSION.lock().unwrap();
    if let Some(session) = guard.take() {
        if auto_delete && !session.files.is_empty() && !shots_dir.is_empty() {
            let mut n = 0;
            for f in &session.files {
                if std::fs::remove_file(Path::new(&shots_dir).join(&f.name)).is_ok() {
                    n += 1;
                }
            }
            if n > 0 {
                eprintln!("[quest-shot] 已删除 {n} 张原图（自动删除截图文件已开启）");
            }
        }
        cleanup(&session.dir);
    }
    drop(guard);
    snapshot()
}

pub fn state() -> Value {
    snapshot()
}

/// 移除一张（重排编号由渲染层重画）
pub fn remove(app: &AppHandle, name: &str) -> Value {
    let _ = app;
    let mut guard = SESSION.lock().unwrap();
    if let Some(session) = guard.as_mut() {
        if let Some(i) = session.files.iter().position(|f| f.name == name) {
            let _ = std::fs::remove_file(&session.files[i].path);
            session.files.remove(i);
        }
    }
    drop(guard);
    snapshot()
}

/// 缩略图：宽 480 + JPEG 72（一张几十 KB，10 张也不会卡）
fn make_thumb(path: &Path) -> Option<(u32, u32, String)> {
    let img = image::open(path).ok()?;
    let (w, h) = (img.width(), img.height());
    if w == 0 || h == 0 {
        return None;
    }
    let tw = 480u32.min(w);
    let th = ((h as f64) * (tw as f64 / w as f64)).round().max(1.0) as u32;
    let small = img.resize_exact(tw, th, FilterType::Triangle).to_rgb8();
    let mut buf: Vec<u8> = Vec::new();
    {
        let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, 72);
        enc.encode_image(&small).ok()?;
    }
    let b64 = base64::engine::general_purpose::STANDARD.encode(&buf);
    Some((w, h, format!("data:image/jpeg;base64,{b64}")))
}

fn size_of(path: &Path) -> (u32, u32) {
    image::image_dimensions(path).unwrap_or((0, 0))
}

/// 新截图进来（watch.rs 的"任意新 PNG"回调）
pub fn take_file(app: &AppHandle, file_name: &str) {
    let mut guard = match SESSION.lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    let Some(session) = guard.as_mut() else {
        return;
    };
    let st = app.state::<AppState>();
    let shots_dir = settings::s(&st.settings.lock().unwrap(), "screenshotsPath").to_string();
    let Some(entry) = take_file_into(session, &shots_dir, file_name) else {
        return;
    };
    drop(guard);
    let _ = app.emit("quest-shot:file", entry);
}

/// 复制 + 缩略图 + 记账（不碰全局状态，单测直接调）
fn take_file_into(session: &mut Session, shots_dir: &str, file_name: &str) -> Option<Value> {
    if shots_dir.is_empty() {
        return None;
    }
    let src = Path::new(shots_dir).join(file_name);
    let idx = session.files.len() + 1;
    let dst = session.dir.join(format!("{idx:02}-{file_name}"));
    if let Err(e) = std::fs::copy(&src, &dst) {
        eprintln!("[quest-shot] 复制截图失败：{file_name} {e}");
        return None;
    }
    let (w, h) = size_of(&dst);
    let thumb = make_thumb(&dst).map(|(_, _, t)| t).unwrap_or_default();
    let at = watch::now_ms();
    let entry = json!({
        "name": file_name,
        "thumb": thumb,
        "w": w,
        "h": h,
        "at": at,
    });
    session.files.push(FileEntry {
        name: file_name.to_string(),
        path: dst,
        thumb,
        w,
        h,
        at,
    });
    eprintln!("[quest-shot] 收到第 {idx} 张：{file_name}（{w}x{h}）");
    Some(entry)
}

// ---------------------------------------------------------------------------
// 任务表（quests-dump.json + quests-overlay.json 补录）
// ---------------------------------------------------------------------------

static TASKS: OnceLock<Mutex<Option<Arc<Vec<Value>>>>> = OnceLock::new();

fn tasks_cell() -> &'static Mutex<Option<Arc<Vec<Value>>>> {
    TASKS.get_or_init(|| Mutex::new(None))
}

fn name_key(name: &str) -> String {
    name.chars().filter(|c| !c.is_whitespace()).collect()
}

/// 合并补录层（data/quests-overlay.json）：按 id + 任务名去重，同 id/同名以 dump 为准。
/// 文件缺失/损坏一律静默跳过 —— 补录挂了不能拖死主任务库。
pub fn apply_overlay(tasks: &mut Vec<Value>, data_dir: &Path) {
    let file = data_dir.join("quests-overlay.json");
    let Ok(text) = std::fs::read_to_string(&file) else {
        return;
    };
    let Ok(overlay) = serde_json::from_str::<Value>(&text) else {
        return;
    };
    let Some(list) = overlay.get("tasks").and_then(|v| v.as_array()) else {
        return;
    };
    let mut ids: std::collections::HashSet<String> = tasks
        .iter()
        .filter_map(|t| t.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()))
        .collect();
    let mut names: std::collections::HashSet<String> = tasks
        .iter()
        .filter_map(|t| t.get("name").and_then(|v| v.as_str()).map(name_key))
        .collect();
    let mut applied = 0;
    for t in list {
        let Some(name) = t.get("name").and_then(|v| v.as_str()) else {
            continue;
        };
        let id = t.get("id").and_then(|v| v.as_str()).unwrap_or("");
        if (!id.is_empty() && ids.contains(id)) || names.contains(&name_key(name)) {
            continue;
        }
        if !id.is_empty() {
            ids.insert(id.to_string());
        }
        names.insert(name_key(name));
        tasks.push(t.clone());
        applied += 1;
    }
    if applied > 0 {
        eprintln!("[quest-shot] 任务表合入补录 {applied} 条");
    }
    // 补丁层：按 id 改已有任务（objectives 按目标 id 合并）
    let Some(patches) = overlay.get("patches").and_then(|v| v.as_object()) else {
        return;
    };
    for (tid, patch) in patches {
        let Some(task) = tasks
            .iter_mut()
            .find(|t| t.get("id").and_then(|v| v.as_str()) == Some(tid.as_str()))
        else {
            continue;
        };
        let obj_patch = patch.get("objectives").and_then(|v| v.as_object());
        if let (Some(op), Some(objs)) = (obj_patch, task.get_mut("objectives").and_then(|v| v.as_array_mut())) {
            for o in objs.iter_mut() {
                let oid = o.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let Some(p) = op.get(&oid).and_then(|v| v.as_object()) else {
                    continue;
                };
                if let Some(map) = o.as_object_mut() {
                    for (k, v) in p {
                        map.insert(k.clone(), v.clone());
                    }
                }
            }
        }
        if let (Some(pmap), Some(tmap)) = (patch.as_object(), task.as_object_mut()) {
            for (k, v) in pmap {
                if k == "objectives" || k.starts_with('_') {
                    continue;
                }
                tmap.insert(k.clone(), v.clone());
            }
        }
    }
}

fn load_tasks(data_dir: &Path) -> Vec<Value> {
    let file = data_dir.join("quests-dump.json");
    let Ok(text) = std::fs::read_to_string(&file) else {
        eprintln!("[quest-shot] 任务数据读取失败：{}", file.display());
        return Vec::new();
    };
    let Ok(dump) = serde_json::from_str::<Value>(&text) else {
        eprintln!("[quest-shot] 任务数据解析失败：{}", file.display());
        return Vec::new();
    };
    let mut tasks: Vec<Value> = dump
        .get("tasks")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    apply_overlay(&mut tasks, data_dir);
    tasks
}

pub fn quest_tasks(data_dir: &Path) -> Arc<Vec<Value>> {
    let cell = tasks_cell();
    let need = cell.lock().map(|g| g.is_none()).unwrap_or(false);
    if need {
        let loaded = Arc::new(load_tasks(data_dir));
        if let Ok(mut g) = cell.lock() {
            *g = Some(loaded);
        }
    }
    cell.lock()
        .ok()
        .and_then(|g| g.clone())
        .unwrap_or_else(|| Arc::new(Vec::new()))
}

// ---------------------------------------------------------------------------
// 识别
// ---------------------------------------------------------------------------

fn emit_progress(app: &AppHandle, done: usize, total: usize, row: usize, rows: usize, phase: &str) {
    let _ = app.emit(
        "quest-shot:progress",
        json!({ "done": done, "total": total, "row": row, "rows": rows, "phase": phase }),
    );
}

struct Shot {
    name: String,
    path: PathBuf,
    w: u32,
    h: u32,
}

fn shot_files() -> Option<(String, Vec<Shot>)> {
    let guard = SESSION.lock().ok()?;
    let s = guard.as_ref()?;
    let files = s
        .files
        .iter()
        .map(|f| Shot {
            name: f.name.clone(),
            path: f.path.clone(),
            w: f.w,
            h: f.h,
        })
        .collect::<Vec<_>>();
    Some((s.mode.clone(), files))
}

fn region_cmd(path: &Path, rect: Rect) -> String {
    format!(
        r#"f "{}" {} {} {} {}"#,
        path.display(),
        rect.x.max(0),
        rect.y.max(0),
        rect.w.max(1),
        rect.h.max(1)
    )
}

/// 商人页一张图 -> [{line, status}]（按像素切行，逐行 OCR）
fn recognize_trader_image(
    app: Option<&AppHandle>,
    shot: &Shot,
    img_index: usize,
    total: usize,
) -> Vec<Value> {
    let Ok(img) = image::open(&shot.path) else {
        return Vec::new();
    };
    let rgb = img.to_rgb8();
    let (w, h) = (rgb.width() as i64, rgb.height() as i64);
    let bands = detect_rows(&rgb, trader_list_box(w, h));
    let badge = ocr::recognize(&region_cmd(&shot.path, trader_status_box(w, h))).unwrap_or_default();
    let badge_status = status_from_badge(&badge);
    let mut out: Vec<Value> = Vec::new();
    let mut skipped_locked = 0;
    for (k, band) in bands.iter().enumerate() {
        if let Some(a) = app {
            emit_progress(a, img_index, total, k + 1, bands.len(), "row");
        }
        if band.cls == Class::Locked {
            skipped_locked += 1;
            continue;
        }
        let rect = Rect {
            x: band.x + (band.w as f64 * 0.03).round() as i64,
            y: band.y + 2,
            w: (band.w as f64 * 0.9).round().max(8.0) as i64,
            h: (band.h - 4).max(8),
        };
        let text = match ocr::recognize(&region_cmd(&shot.path, rect)) {
            Ok(t) => t,
            Err(e) => {
                eprintln!("[quest-shot] 行识别失败（{}）：{e}", shot.name);
                continue;
            }
        };
        let status = if band.cls == Class::Selected {
            badge_status
        } else {
            status_of_class(band.cls)
        };
        for ln in text.lines() {
            let line = ln.trim();
            // 顶上"显示已完成 / 显示未解锁"那条过滤栏偶尔会被切进来，它不是任务
            if line.is_empty() || line.contains("显示已完成") || line.contains("显示未解锁") {
                continue;
            }
            out.push(json!({ "line": line, "status": status }));
        }
    }
    eprintln!(
        "[quest-shot] 商人页 {}：{w}x{h} 切出 {} 行 / 跳过未解锁 {} 行 / 徽标「{}」→ {}",
        shot.name,
        bands.len(),
        skipped_locked,
        badge.chars().filter(|c| !c.is_whitespace()).collect::<String>(),
        if badge_status.is_empty() { "认不出" } else { badge_status }
    );
    out
}

/// 识别本轮所有截图并匹配任务（阻塞；由 api_call 在阻塞线程里调用）
pub fn ocr(app: &AppHandle) -> Value {
    if BUSY.swap(true, Ordering::SeqCst) {
        return json!({ "ok": false, "error": "正在识别中，请稍等" });
    }
    let result = ocr_inner(app);
    BUSY.store(false, Ordering::SeqCst);
    result
}

fn ocr_inner(app: &AppHandle) -> Value {
    let Some((mode, files)) = shot_files() else {
        return json!({ "ok": false, "error": "没有正在进行的截图会话" });
    };
    if files.is_empty() {
        return json!({ "ok": false, "error": "还没有截到图" });
    }
    if let Err(e) = ocr::ensure() {
        eprintln!("[quest-shot] 识别中止：OCR 引擎未就绪（{e}）");
        return json!({ "ok": false, "error": "OCR 引擎未就绪（PaddleOCR 加载失败），稍后再试" });
    }
    let data_dir = app.state::<AppState>().data_root.clone();
    recognize_batch(Some(app), &mode, &files, &data_dir)
}

/// 一批截图 -> 任务匹配结果（`app` 为 None 时不发进度事件，自检用）
fn recognize_batch(
    app: Option<&AppHandle>,
    mode: &str,
    files: &[Shot],
    data_dir: &Path,
) -> Value {
    let mode = if mode == "trader" { "trader" } else { "character" };
    let total = files.len();
    let mut lines: Vec<Value> = Vec::new();
    let mut failed = 0usize;
    let t0 = std::time::Instant::now();
    eprintln!("[quest-shot] 开始识别 {total} 张（{mode}；识别期间查价已暂停）");

    for (i, shot) in files.iter().enumerate() {
        if let Some(a) = app {
            emit_progress(a, i, total, 0, 0, "image");
        }
        if mode == "trader" {
            let rows = recognize_trader_image(app, shot, i, total);
            if rows.is_empty() {
                failed += 1;
                eprintln!("[quest-shot] 第 {} 张没切出任务行：{}", i + 1, shot.name);
            }
            lines.extend(rows);
        } else {
            let rect = quest_list_box(shot.w as i64, shot.h as i64);
            let text = match ocr::recognize(&region_cmd(&shot.path, rect)) {
                Ok(t) => t,
                Err(e) => {
                    eprintln!("[quest-shot] 第 {} 张识别失败（{}）：{e}", i + 1, shot.name);
                    String::new()
                }
            };
            if text.trim().is_empty() {
                failed += 1;
                continue;
            }
            for ln in text.lines() {
                if !ln.trim().is_empty() {
                    lines.push(json!(ln));
                }
            }
        }
    }

    let tasks = quest_tasks(data_dir);
    let index = questmatch::build_index(&tasks);
    let res = questmatch::match_quest_lines(&lines, &index);
    let mut counts: std::collections::HashMap<String, i64> = std::collections::HashMap::new();
    if let Some(arr) = res.get("matched").and_then(|v| v.as_array()) {
        for m in arr {
            let key = m
                .get("status")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("unknown")
                .to_string();
            *counts.entry(key).or_insert(0) += 1;
        }
    }
    let count_of = |k: &str| counts.get(k).copied().unwrap_or(0);
    let by_status = json!({
        "active": count_of("active"),
        "done": count_of("done"),
        "failed": count_of("failed"),
        "unknown": count_of("unknown"),
    });
    let matched_n = res.get("matched").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
    let ambiguous_n = res
        .get("ambiguous")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    eprintln!(
        "[quest-shot] 识别完成：{mode} / {total} 张 / {} 行 / 命中 {matched_n}（进行中 {} 完成 {} 不想做/失败 {} 未定 {}）/ 存疑 {ambiguous_n} / 失败 {failed}，用时 {}ms",
        lines.len(),
        by_status["active"],
        by_status["done"],
        by_status["failed"],
        by_status["unknown"],
        t0.elapsed().as_millis()
    );

    json!({
        "ok": true,
        "mode": mode,
        "images": total,
        "failed": failed,
        "lines": lines.len(),
        "byStatus": by_status,
        "matched": res.get("matched").cloned().unwrap_or(json!([])),
        "ambiguous": res.get("ambiguous").cloned().unwrap_or(json!([])),
        "unmatched": res.get("unmatched").cloned().unwrap_or(json!(0)),
    })
}

/// `--quest-shot-test <png> [trader|character]`：不开窗口跑一遍"切行 → OCR → 匹配"，
/// 把摘要打到 stdout（排错用：判断是切行、OCR 还是任务库的问题）。
pub fn selftest(path: &Path, mode: &str) -> String {
    let (w, h) = size_of(path);
    if w == 0 || h == 0 {
        return format!("读不到 PNG 尺寸：{}", path.display());
    }
    if let Err(e) = ocr::ensure() {
        return format!("OCR 未就绪：{e}");
    }
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let shot = Shot {
        name,
        path: path.to_path_buf(),
        w,
        h,
    };
    let data_dir = paths::data_root();
    let tasks = quest_tasks(&data_dir);
    let res = recognize_batch(None, mode, std::slice::from_ref(&shot), &data_dir);
    let matched = res["matched"].as_array().cloned().unwrap_or_default();
    let mut out = format!(
        "图片 {w}x{h} / 任务库 {} 条 / 命中 {} / 存疑 {} / 未匹配行 {}",
        tasks.len(),
        matched.len(),
        res["ambiguous"].as_array().map(|a| a.len()).unwrap_or(0),
        res["unmatched"],
    );
    for m in matched {
        out.push_str(&format!(
            "\n  命中：{}（{}）状态={}",
            m["name"].as_str().unwrap_or("?"),
            m["id"].as_str().unwrap_or("?"),
            m["status"].as_str().unwrap_or("")
        ));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn take_file_copies_and_thumbnails() {
        let root = std::env::temp_dir().join("aq-questshot-take");
        let _ = std::fs::remove_dir_all(&root);
        let shots = root.join("shots");
        let session_dir = root.join("session");
        std::fs::create_dir_all(&shots).unwrap();
        std::fs::create_dir_all(&session_dir).unwrap();
        let png = shots.join("2026-12-20[10-00]_1.0, 2.0, 3.0_0,0,0,1_1.0 (0).png");
        RgbImage::from_pixel(640, 360, image::Rgb([20, 30, 40]))
            .save(&png)
            .unwrap();
        let mut session = Session {
            dir: session_dir.clone(),
            mode: "trader".into(),
            files: Vec::new(),
        };
        let name = png.file_name().unwrap().to_string_lossy().to_string();
        let entry = take_file_into(&mut session, &shots.to_string_lossy(), &name).unwrap();
        assert_eq!(entry["w"], 640);
        assert_eq!(entry["h"], 360);
        assert!(entry["thumb"].as_str().unwrap().starts_with("data:image/jpeg;base64,"));
        assert_eq!(session.files.len(), 1);
        let copied = session.dir.join(format!("01-{name}"));
        assert!(copied.is_file());
        // 第二张编号要接上
        let entry2 = take_file_into(&mut session, &shots.to_string_lossy(), &name).unwrap();
        assert_eq!(entry2["name"], name);
        assert!(session_dir.join(format!("02-{name}")).is_file());
    }

    /// 造一张"两行棕 + 一行蓝 + 一行黑 + 每行之间 4px 近黑分隔线"的假商人页
    fn fake_list() -> RgbImage {
        let (w, h) = (1920u32, 1080u32);
        let mut img = RgbImage::from_pixel(w, h, image::Rgb([2, 2, 2]));
        let box_ = trader_list_box(w as i64, h as i64);
        let colors = [
            (32, 22, 10),  // 棕 = 进行中
            (13, 23, 32),  // 蓝 = 已完成
            (23, 25, 25),  // 黑 = 失败
            (31, 13, 13),  // 暗红 = 未解锁
            (158, 158, 148), // 白 = 选中
        ];
        let row_h = 63i64;
        let gap = 5i64;
        let mut y = box_.y;
        for c in colors {
            for yy in y..(y + row_h) {
                for xx in 0..box_.w {
                    img.put_pixel(xx as u32, yy as u32, image::Rgb([c.0 as u8, c.1 as u8, c.2 as u8]));
                }
            }
            y += row_h + gap;
        }
        img
    }

    #[test]
    fn classifies_measured_colors() {
        assert_eq!(classify_color(2, 2, 2), Class::Gap);
        assert_eq!(classify_color(158, 158, 148), Class::Selected);
        assert_eq!(classify_color(32, 22, 10), Class::Active);
        assert_eq!(classify_color(13, 23, 32), Class::Done);
        assert_eq!(classify_color(23, 25, 25), Class::Failed);
        assert_eq!(classify_color(31, 13, 13), Class::Locked);
    }

    #[test]
    fn detects_five_rows_in_order() {
        let img = fake_list();
        let rows = detect_rows(&img, trader_list_box(1920, 1080));
        let classes: Vec<&str> = rows.iter().map(|r| r.cls.as_str()).collect();
        assert_eq!(classes, vec!["active", "done", "failed", "locked", "selected"]);
        // 行高≈63，别把分隔线算进来
        assert!(rows.iter().all(|r| r.h >= 50 && r.h <= 70));
    }

    #[test]
    fn badge_status_is_parsed() {
        assert_eq!(status_from_badge("任意地点 完成"), "done");
        assert_eq!(status_from_badge("未完成"), "active");
        assert_eq!(status_from_badge("进行中"), "active");
        assert_eq!(status_from_badge("失败"), "failed");
        assert_eq!(status_from_badge(""), "");
    }

    #[test]
    fn overlay_adds_and_patches() {
        let dir = std::env::temp_dir().join("aq-questshot-overlay");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("quests-overlay.json"),
            r#"{"tasks":[{"id":"n1","name":"新任务"},{"id":"a","name":"已有任务"}],
               "patches":{"a":{"objectives":{"o1":{"text":"改过的目标"}}}}}"#,
        )
        .unwrap();
        let mut tasks = vec![json!({"id":"a","name":"已有任务","objectives":[{"id":"o1","text":"旧目标"}]})];
        apply_overlay(&mut tasks, &dir);
        assert_eq!(tasks.len(), 2);
        assert_eq!(tasks[1]["name"], "新任务");
        assert_eq!(tasks[0]["objectives"][0]["text"], "改过的目标");
    }

    #[test]
    fn thumb_generation_is_jpeg_data_uri() {
        let dir = std::env::temp_dir().join("aq-questshot-thumb");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("a.png");
        RgbImage::from_pixel(200, 100, image::Rgb([10, 20, 30]))
            .save(&p)
            .unwrap();
        let (w, h, thumb) = make_thumb(&p).unwrap();
        assert_eq!((w, h), (200, 100));
        assert!(thumb.starts_with("data:image/jpeg;base64,"));
        assert!(thumb.len() > 100);
    }
}
