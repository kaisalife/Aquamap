//! OCR 查价：热键 → 识别光标附近区域 → 匹配物品 → 弹浮窗。
//!
//! 对齐 Electron 版行为：只认物品名那一行（浮窗只显示第一行），
//! 价格取 `economy-dump.json` 的当前模式；识别不到就弹一行提示，不静默。

use crate::ocr;
use crate::{keys, settings};
use crate::state::AppState;
use serde_json::{json, Value};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

/// 截屏区域：以光标为中心偏右（游戏内物品提示一般出现在鼠标右侧）
const REGION_W: i32 = 560;
const REGION_H: i32 = 180;

/// 最近一次识别结果。页面可能比事件更晚就绪（首次建窗），
/// 所以页面加载完会用 `ocr:last` 主动拉一次，不依赖 emit 的时序。
static LAST: Mutex<Option<Value>> = Mutex::new(None);

pub fn last() -> Value {
    LAST.lock()
        .ok()
        .and_then(|g| g.clone())
        .unwrap_or(Value::Null)
}

pub fn trigger(app: AppHandle) {
    eprintln!("[ocr] 收到查价触发");
    // 任务截图识别期间禁掉查价：两边抢同一个 Paddle 串行管道，识别会串包
    if crate::questshot::busy() {
        show(&app, json!({ "notice": "任务截图识别中，查价暂时不可用" }));
        return;
    }
    std::thread::spawn(move || {
        let (enabled, mode, data_root) = {
            let st = app.state::<AppState>();
            let c = st.settings.lock().unwrap();
            (
                settings::b(&c, "ocrEnabled", false),
                settings::s(&c, "gameMode").to_string(),
                st.data_root.clone(),
            )
        };
        if !enabled {
            show(
                &app,
                json!({ "notice": "识物没打开：设置里勾选「识物（OCR 查价）」后重试" }),
            );
            return;
        }
        let (cx, cy) = crate::windows::cursor_screen_pos();
        let x = (cx + 24).max(0);
        let y = (cy - 40).max(0);
        let cmd = format!("{x} {y} {REGION_W} {REGION_H}");
        let t0 = std::time::Instant::now();
        crate::commands::app_log(&app, &format!("[ocr] 查价触发 {cmd}"));
        // 先给一句"在识别"：OCR 首次要加载模型、截屏 + 识别要好几秒，
        // 什么都不弹会让用户以为 F3 没生效（Electron 版同样会先画提示）。
        show(&app, json!({ "notice": "截取区域 · 识别文字中…" }));
        let text = match ocr::recognize(&cmd) {
            Ok(t) => t,
            Err(e) => {
                eprintln!("[ocr] 识别失败：{e}");
                crate::commands::app_log(
                    &app,
                    &format!("[ocr] 查价失败（{} ms）：{e}", t0.elapsed().as_millis()),
                );
                show(&app, json!({ "notice": format!("OCR 不可用：{e}") }));
                return;
            }
        };
        crate::commands::app_log(
            &app,
            &format!(
                "[ocr] 查价成功（{} ms）：{}",
                t0.elapsed().as_millis(),
                text.replace('\n', " | ")
            ),
        );
        eprintln!("[ocr] 识别文本：{}", text.replace('\n', " | "));
        let first = text
            .lines()
            .map(|l| l.trim())
            .find(|l| !l.is_empty())
            .unwrap_or("")
            .to_string();
        if first.is_empty() {
            show(&app, json!({ "notice": "没识别到文字：把鼠标停在物品名上再按一次" }));
            return;
        }
        let mode = if mode == "auto" { "pve" } else { mode.as_str() };
        match keys::find_item(&data_root, &first, mode) {
            Some(v) => {
                // 这件东西"该卖还是该留"：任务需求 + 藏身处需求（只列还没建到的等级）+ 剧情需求
                // （Electron 的 needsOfItem，数据都是离线 dump；藏身处按当前模式的设施等级过滤）
                let id = v.get("id").and_then(|x| x.as_str()).unwrap_or("").to_string();
                let cfg = {
                    let st = app.state::<AppState>();
                    let c = st.settings.lock().unwrap();
                    c.clone()
                };
                let tasks = keys::task_needs(&data_root, &cfg, mode, &id);
                let hideout = keys::hideout_needs(&data_root, &cfg, mode, &id);
                let storyline = keys::storyline_needs(&data_root, &cfg, mode, &id);
                let needs = keys::summarize_needs(&tasks, &hideout, &storyline);
                crate::commands::app_log(
                    &app,
                    &format!(
                        "[ocr] 需求：{} 任务 {} / 藏身处 {} / 剧情 {}（FIR {}）",
                        v.get("name").and_then(|x| x.as_str()).unwrap_or(""),
                        tasks.len(),
                        hideout.len(),
                        storyline.len(),
                        needs
                            .pointer("/fir/total")
                            .and_then(|x| x.as_i64())
                            .unwrap_or(0)
                    ),
                );
                show(
                    &app,
                    json!({
                        "name": v["name"],
                        "raw": first,
                        "mode": mode,
                        "needs": needs,
                        "match": {
                            "flea": v["flea"],
                            "avg24": v["avg24"],
                            "buy": v["buy"],
                        },
                    }),
                )
            }
            None => show(
                &app,
                json!({ "raw": first, "notice": format!("没匹配到物品：「{first}」") }),
            ),
        }
    });
}

/// 建/复用浮窗，贴光标右下、夹在工作区内
fn show(app: &AppHandle, payload: Value) {
    if let Ok(mut g) = LAST.lock() {
        *g = Some(payload.clone());
    }
    let app2 = app.clone();
    let (cx, cy) = crate::windows::cursor_screen_pos();
    let _ = app.run_on_main_thread(move || {
        if let Some(w) = app2.get_webview_window("ocr") {
            let _ = w.set_position(tauri::PhysicalPosition::new(cx + 18, cy + 18));
            let _ = w.show();
            let _ = app2.emit_to("ocr", "ocr:result", payload);
            return;
        }
        let built = WebviewWindowBuilder::new(
            &app2,
            "ocr",
            WebviewUrl::App("ocr-price.html".into()),
        )
        .title("查价")
        .inner_size(360.0, 260.0)
        .decorations(false)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .focused(false)
        .visible(false)
        .build();
        match built {
            Ok(w) => {
                let _ = w.set_position(tauri::PhysicalPosition::new(cx + 18, cy + 18));
                let _ = w.show();
                let _ = app2.emit_to("ocr", "ocr:result", payload.clone());
                // 兜底：页面若在 emit 之后才绑定监听，加载完会自己用 ocr:last 拉取
                let app3 = app2.clone();
                std::thread::spawn(move || {
                    for ms in [400u64, 1000, 2200] {
                        std::thread::sleep(std::time::Duration::from_millis(ms));
                        let _ = app3.emit_to("ocr", "ocr:result", payload.clone());
                    }
                });
            }
            Err(e) => eprintln!("[ocr] 建窗失败：{e}"),
        }
    });
}

/// 页面渲染完把内容高度报回来，浮窗按内容自适应（少了 260 高的大片空白）
pub fn resize(app: &AppHandle, h: f64) {
    // 上限放到 900：需求全列（最多 25 条藏身处）时不能裁掉内容
    let h = h.clamp(60.0, 900.0);
    match app.get_webview_window("ocr") {
        Some(w) => {
            if let Err(e) = w.set_size(tauri::LogicalSize::new(360.0, h)) {
                eprintln!("[ocr] 自适应高度失败：{e}");
            }
        }
        None => eprintln!("[ocr] resize 时找不到窗口"),
    }
}
