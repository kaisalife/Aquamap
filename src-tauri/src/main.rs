// 发布版不弹控制台；调试版保留（--selftest 要用到 stdout）
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
// settings.rs 里的默认配置是一棵很大的 json! 宏树，默认递归上限不够
#![recursion_limit = "512"]

mod autoshot;
mod commands;
mod diag;
mod econ;
mod events;
mod fitness;
mod game_mode;
mod goon;
mod gunsmith;
mod hotkeys;
mod keys;
mod maps;
mod mode;
mod ocr;
mod ocrprice;
mod parse;
mod paths;
// 转生检测（对齐 Electron 版 src/prestige.js）：纯逻辑 + 单测，questlog 里接线
#[allow(dead_code)]
mod prestige;
mod protocol;
mod questlog;
mod questmatch;
mod questshot;
mod room;
mod server;
mod settings;
mod state;
mod update;
mod watch;
mod windows;

use state::AppState;
use tauri::Manager;

fn main() {
    // 无 GUI 自检：cargo run -- --selftest
    if std::env::args().any(|a| a == "--selftest") {
        let code = commands::selftest();
        std::process::exit(code);
    }
    // 查价浮窗的"需求"（任务/藏身处/剧情）冒烟测试：--needs-test "电线"
    // 不启 GUI、不跑 OCR，直接走 ocrprice 的同一套数据查询，用来核对藏身处等级过滤
    if let Some(i) = std::env::args().position(|a| a == "--needs-test") {
        let q = std::env::args()
            .nth(i + 1)
            .unwrap_or_else(|| "电线".to_string());
        let mode = std::env::args().nth(i + 2).unwrap_or_else(|| "pve".to_string());
        std::process::exit(commands::needs_test(&q, &mode));
    }

    // 自动截图按键冒烟测试：--autoshot-test "PrintScreen"（不吃局内/前台判定，只验按键通道）
    if let Some(i) = std::env::args().position(|a| a == "--autoshot-test") {
        let key = std::env::args()
            .nth(i + 1)
            .unwrap_or_else(|| "PrintScreen".to_string());
        std::process::exit(autoshot::cli_test(&key));
    }
    // OCR 截屏模式冒烟测试：--ocr-grab-test x y w h（查价走的就是这条协议）
    if let Some(i) = std::env::args().position(|a| a == "--ocr-grab-test") {
        let nums: Vec<i32> = std::env::args()
            .skip(i + 1)
            .take(4)
            .filter_map(|s| s.parse().ok())
            .collect();
        if nums.len() < 4 {
            eprintln!("用法：--ocr-grab-test x y w h");
            std::process::exit(2);
        }
        println!("[ocr] 截屏 {} {} {} {}，启动常驻服务…", nums[0], nums[1], nums[2], nums[3]);
        let t = std::time::Instant::now();
        match ocr::ensure() {
            Ok(seed) => println!("[ocr] 就绪（{seed}，耗时 {} ms）", t.elapsed().as_millis()),
            Err(e) => {
                eprintln!("[ocr] 启动失败：{e}");
                std::process::exit(1);
            }
        }
        let cmd = format!("{} {} {} {}", nums[0], nums[1], nums[2], nums[3]);
        match ocr::recognize(&cmd) {
            Ok(text) => println!("[ocr] 截屏识别（{} ms）：\n{}", t.elapsed().as_millis(), text),
            Err(e) => {
                eprintln!("[ocr] 截屏识别失败：{e}");
                std::process::exit(1);
            }
        }
        std::process::exit(0);
    }
    // OCR 进程被结束掉之后能否自动拉起：--ocr-restart-test [x y w h]
    // 步骤：先识别一次 → 杀掉子进程（等价于任务管理器里结束 paddle_ocr.exe）→ 再识别一次
    if let Some(i) = std::env::args().position(|a| a == "--ocr-restart-test") {
        let nums: Vec<i32> = std::env::args()
            .skip(i + 1)
            .take(4)
            .filter_map(|s| s.parse().ok())
            .collect();
        let (x, y, w, h) = if nums.len() == 4 {
            (nums[0], nums[1], nums[2], nums[3])
        } else {
            (0, 0, 400, 200)
        };
        let cmd = format!("{x} {y} {w} {h}");
        println!("[ocr] 第一次识别（{cmd}）…");
        match ocr::recognize(&cmd) {
            Ok(t) => println!("[ocr] 第一次成功：{}", t.replace('\n', " | ")),
            Err(e) => {
                eprintln!("[ocr] 第一次就失败：{e}");
                std::process::exit(1);
            }
        }
        if !ocr::kill_child_for_test() {
            eprintln!("[ocr] 没能杀掉子进程（进程不在？）");
            std::process::exit(1);
        }
        println!("[ocr] 已结束 paddle_ocr.exe，马上再识别一次…");
        match ocr::recognize(&cmd) {
            Ok(t) => {
                println!("[ocr] 杀掉后第二次成功（已自动重启）：{}", t.replace('\n', " | "));
                std::process::exit(0);
            }
            Err(e) => {
                eprintln!("[ocr] 杀掉后仍然失败：{e}");
                std::process::exit(1);
            }
        }
    }
    // OCR 冒烟测试：cargo run -- --ocr-test <图片路径>
    if let Some(i) = std::env::args().position(|a| a == "--ocr-test") {
        let Some(p) = std::env::args().nth(i + 1) else {
            eprintln!("用法：--ocr-test <png 路径>");
            std::process::exit(2);
        };
        let path = std::path::PathBuf::from(p);
        let Some((w, h)) = ocr::png_size(&path) else {
            eprintln!("读不到 PNG 尺寸：{}", path.display());
            std::process::exit(2);
        };
        println!("[ocr] 图片 {}x{}，启动常驻服务…", w, h);
        let t = std::time::Instant::now();
        match ocr::ensure() {
            Ok(seed) => println!("[ocr] 就绪（{}，耗时 {} ms）", seed, t.elapsed().as_millis()),
            Err(e) => {
                eprintln!("[ocr] 启动失败：{e}");
                std::process::exit(1);
            }
        }
        let cmd = format!(r#"f "{}" 0 0 {w} {h}"#, path.display());
        match ocr::recognize(&cmd) {
            Ok(text) => {
                println!("[ocr] 识别结果（{} ms）：\n{}", t.elapsed().as_millis(), text);
                let first = text.lines().next().unwrap_or("").trim().to_string();
                if !first.is_empty() {
                    let root = paths::data_root();
                    match keys::find_item(&root, &first, "pve") {
                        Some(v) => println!(
                            "[ocr] 价格匹配：{} | 跳蚤 {} | 24h 均价 {} | 商人收购 {} 家",
                            v["name"].as_str().unwrap_or("?"),
                            v["flea"].to_string(),
                            v["avg24"].to_string(),
                            v["buy"].as_array().map(|a| a.len()).unwrap_or(0),
                        ),
                        None => println!("[ocr] 价格匹配：没有叫「{first}」的物品"),
                    }
                }
            }
            Err(e) => {
                eprintln!("[ocr] 识别失败：{e}");
                std::process::exit(1);
            }
        }
        std::process::exit(0);
    }

    // 任务截图流水线自检：cargo run -- --quest-shot-test <png> [trader|character]
    if let Some(i) = std::env::args().position(|a| a == "--quest-shot-test") {
        let Some(p) = std::env::args().nth(i + 1) else {
            eprintln!("用法：--quest-shot-test <png 路径> [trader|character]");
            std::process::exit(2);
        };
        let mode = std::env::args()
            .nth(i + 2)
            .unwrap_or_else(|| "trader".to_string());
        let out = questshot::selftest(std::path::Path::new(&p), &mode);
        println!("{out}");
        std::process::exit(0);
    }

    // 改枪指南的数据重建：--gunsmith-build [本地 json | URL]（默认拉 json.tarkov.dev）
    if let Some(i) = std::env::args().position(|a| a == "--gunsmith-build") {
        let src = std::env::args().nth(i + 1);
        std::process::exit(gunsmith::cli_build(src.as_deref()));
    }
    // 改枪指南冒烟测试：--gunsmith-test "AK-74N" [regular|pve|pvps]
    if let Some(i) = std::env::args().position(|a| a == "--gunsmith-test") {
        let q = std::env::args()
            .nth(i + 1)
            .unwrap_or_else(|| "AK-74N".to_string());
        let mode = std::env::args()
            .nth(i + 2)
            .unwrap_or_else(|| "regular".to_string());
        std::process::exit(gunsmith::cli_test(&q, &mode));
    }

    let data_root = paths::data_root();
    let app_data = paths::app_data_root();
    if !data_root.join("maps-dump.json").is_file() {
        eprintln!(
            "[aquamap] 警告：{} 里没有 maps-dump.json，界面会没有地图。\
             用环境变量 AQUAMAP_DATA 指向 Aquamap/data 目录。",
            data_root.display()
        );
    }

    let app_state = AppState::new(data_root, app_data);

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(app_state)
        .register_uri_scheme_protocol("app", |ctx, request| {
            protocol::serve(&ctx.app_handle().clone(), request)
        })
        .invoke_handler(tauri::generate_handler![commands::api_call])
        .on_window_event(|window, event| {
            // 大地图：一失焦就关（和 Electron 版一致；否则整屏置顶窗口会挡住切回游戏）。
            // 开了"常驻内存"（bigmapResident）就只 hide，下次开图秒出。
            if window.label() == "bigmap" {
                if let tauri::WindowEvent::Focused(false) = event {
                    let resident = window
                        .app_handle()
                        .state::<AppState>()
                        .settings
                        .lock()
                        .map(|c| crate::settings::b(&c, "bigmapResident", false))
                        .unwrap_or(false);
                    if resident {
                        let _ = window.hide();
                    } else {
                        let _ = window.close();
                    }
                }
            }
            // 主窗口关闭 = 退出程序：本移植版没有托盘，雷达/查价这些子窗口会一直
            // 挂着让进程退不掉（用户实测"关了主窗口，屏幕上还留着一个等待识别的窗"）。
            // Electron 版默认 minimizeToTray=false，同样是关主窗口就退出。
            if window.label() == "main" {
                if let tauri::WindowEvent::CloseRequested { .. } = event {
                    window.app_handle().exit(0);
                }
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let dump = handle.state::<AppState>().data_root.join("maps-dump.json");
            match commands::load_maps(&handle) {
                Ok(n) => println!("[aquamap] 地图索引已加载：{n} 张"),
                Err(e) => eprintln!("[aquamap] 地图索引加载失败：{e}"),
            }
            if let Some(fetched) = maps::read_fetched_at(&dump) {
                handle
                    .state::<AppState>()
                    .patch(&serde_json::json!({ "mapsVersion": fetched }));
            }
            // 恢复上次看的那张图（settings.lastMapId）；第一次打开落到中心区
            {
                let st = handle.state::<AppState>();
                let last = settings::s(&st.settings.lock().unwrap(), "lastMapId").to_string();
                let hit = {
                    let guard = st.maps.read().unwrap();
                    guard.as_ref().and_then(|m| {
                        m.detail_by_id(&last)
                            .or_else(|| m.detail_by_key("ground-zero"))
                            .cloned()
                    })
                };
                if let Some(d) = hit {
                    let mid = d.get("id").cloned().unwrap_or(serde_json::Value::Null);
                    let mkey = d.get("key").cloned().unwrap_or(serde_json::Value::Null);
                    st.patch(&serde_json::json!({ "mapId": mid, "mapKey": mkey }));
                }
            }
            watch::spawn(handle.clone());
            questlog::spawn(handle.clone());
            // 定时自动截图（模拟游戏截图键）：常驻 1 Hz 线程 + 按配置起停
            autoshot::spawn(handle.clone());
            autoshot::apply(&handle);
            // 战局流程：自动开小地图 / 提示音倒计时 / 三狗提醒（日志事件驱动，见 events.rs）
            events::spawn(handle.clone());
            // 游戏模式：先按设置广播一次"当前生效"，之后每条 Session mode 日志都会重判
            mode::init(&handle);
            // 自动健身宏：常驻线程轮询热键长按（不占全局热键，避免吞掉游戏里的 F9）
            fitness::spawn(handle.clone());
            fitness::apply(&handle);
            fitness::publish_state(&handle);
            econ::spawn(handle.clone());
            windows::spawn_pan_poller(handle.clone());
            windows::spawn_input_poller(handle.clone());
            windows::spawn_wheel_hook(handle.clone());
            // 雷达看门狗：窗口被藏起来/被系统吞掉后自动拉回来（对应 Electron 的 startMiniWatchdog）
            windows::spawn_mini_watchdog(handle.clone());
            // OCR 重启/失败要能写进 app.log（release 没有控制台）
            ocr::set_app(handle.clone());
            // 全局热键（F6 小地图 / F7 大地图…）与雷达窗口
            hotkeys::register_all(&handle);
            {
                let st = handle.state::<AppState>();
                let (radar_on, mini_visible) = {
                    let cfg = st.settings.lock().unwrap();
                    (
                        settings::b(&cfg, "miniRadar", true),
                        settings::b(&cfg, "miniVisible", true),
                    )
                };
                if radar_on && mini_visible {
                    windows::ensure_mini(&handle);
                }
            }
            // 房间联机：设置里启用就直接连；本机服务端按 serverAutoStart 起
            {
                let st = handle.state::<AppState>();
                let (auto_srv, srv_port, room_on) = {
                    let cfg = st.settings.lock().unwrap();
                    (
                        settings::b(&cfg, "serverAutoStart", false),
                        cfg.get("serverPort").and_then(|v| v.as_i64()).unwrap_or(8787),
                        cfg.get("room")
                            .and_then(|r| r.get("enabled"))
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false),
                    )
                };
                if auto_srv {
                    let res = server::start(srv_port as u16);
                    println!(
                        "[local] 自动启动服务端 -> {}",
                        if res["ok"].as_bool().unwrap_or(false) { "OK" } else { "失败" }
                    );
                }
                if room_on {
                    room::apply(&handle);
                }
            }
            // 验收 / 排错用：直接开某个窗口，省得手点
            let args: Vec<String> = std::env::args().collect();
            if args.iter().any(|a| a == "--open-library") {
                windows::open_library(&handle, &serde_json::json!({}));
            }
            if args.iter().any(|a| a == "--open-bigmap") {
                windows::ensure_bigmap(&handle);
            }
            if args.iter().any(|a| a == "--open-gunsmith") {
                gunsmith::open(&handle);
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("Tauri 启动失败");
}
