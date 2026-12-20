//! PaddleOCR 常驻进程封装（对齐 Electron 版 `paddleOcrBin` / `seedPaddleModels`）。
//!
//! 协议（来自 `src/ocr-protocol.js` 与 `ocr-helper/paddle_ocr.py`）：
//!   - 启动后 stderr 打印含 `ready` 才可就绪；失败打印 `MODEL_LOAD_FAIL: ...`；
//!   - 往 stdin 写一行：`x y w h`（自己截屏）或 `f "路径" x y w h`（识别文件/裁剪）；
//!   - stdout 返回多行文本，以 `__OCR_END__` 结束（同一行可能是 `最后一行__OCR_END__`）。
//!
//! 进程只启动一次，模型加载一次；之后一次识别几十毫秒。
//! 模型缓存必须是纯 ASCII（Paddle 的 C++ 读不了中文路径），所以沿用
//! `%ProgramData%\AquaMap\paddlex`，并从随包的 `paddle_ocr_models` 铺过去。

use regex::Regex;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const END_MARK: &str = "__OCR_END__";
const MODEL_NAMES: [&str; 2] = ["PP-OCRv5_mobile_det", "PP-OCRv5_mobile_rec"];

pub struct Ocr {
    stdin: ChildStdin,
    lines: Receiver<String>,
    child: Arc<Mutex<Child>>,
}

/// 找 paddle_ocr.exe：程序旁边 → 安装目录 → 本机那份 2.6.8 目录版
pub fn locate_exe() -> Option<PathBuf> {
    let mut cands: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            cands.push(dir.join("paddle_ocr").join("paddle_ocr.exe"));
            cands.push(dir.join("paddle_ocr.exe"));
            cands.push(dir.join("resources").join("paddle_ocr").join("paddle_ocr.exe"));
        }
    }
    cands.push(PathBuf::from(
        r"D:\takefu-map\淼图(AquaMap)-目录版-2.6.8\resources\paddle_ocr\paddle_ocr.exe",
    ));
    cands.into_iter().find(|p| p.is_file())
}

fn locate_models() -> Option<PathBuf> {
    let mut cands: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            cands.push(dir.join("paddle_ocr_models"));
            cands.push(dir.join("resources").join("paddle_ocr_models"));
        }
    }
    cands.push(PathBuf::from(
        r"D:\takefu-map\淼图(AquaMap)-目录版-2.6.8\resources\paddle_ocr_models",
    ));
    cands.into_iter().find(|p| p.is_dir())
}

fn cache_dir() -> Option<PathBuf> {
    let base = std::env::var("ProgramData").unwrap_or_else(|_| r"C:\ProgramData".into());
    let mut cands = vec![
        Path::new(&base).join("AquaMap").join("paddlex"),
        PathBuf::from(r"C:\AquaMapCache\paddlex"),
    ];
    cands.retain(|p| p.to_string_lossy().is_ascii());
    let dir = cands.into_iter().next()?;
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

fn model_ok(dir: &Path) -> bool {
    let j = std::fs::metadata(dir.join("inference.json")).map(|m| m.len()).unwrap_or(0);
    let p = std::fs::metadata(dir.join("inference.pdiparams")).map(|m| m.len()).unwrap_or(0);
    j > 1024 && p > 1024 * 1024
}

fn copy_dir(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for ent in std::fs::read_dir(src)? {
        let ent = ent?;
        let to = dst.join(ent.file_name());
        if ent.file_type()?.is_dir() {
            copy_dir(&ent.path(), &to)?;
        } else {
            std::fs::copy(ent.path(), &to)?;
        }
    }
    Ok(())
}

/// 把随包模型铺到缓存（缓存已完整就跳过）
fn seed_models(cache: &Path) -> String {
    let Some(src_root) = locate_models() else {
        return "（没找到随包模型，交给 Paddle 自己下载）".into();
    };
    let mut copied = 0;
    let mut failed = 0;
    for name in MODEL_NAMES {
        let dst = cache.join("official_models").join(name);
        if model_ok(&dst) {
            continue;
        }
        let src = src_root.join(name);
        if !model_ok(&src) {
            failed += 1;
            continue;
        }
        let _ = std::fs::remove_dir_all(&dst);
        match copy_dir(&src, &dst) {
            Ok(()) => copied += 1,
            Err(_) => failed += 1,
        }
    }
    if copied > 0 {
        format!("已铺 {copied} 个模型 -> {}", cache.display())
    } else if failed > 0 {
        format!("{failed} 个模型缺失或复制失败")
    } else {
        "缓存已就绪".into()
    }
}

impl Ocr {
    /// 启动常驻进程并等到 `ready`（冷启动要解包 ~880MB，给 90 秒）
    pub fn start() -> Result<(Ocr, String), String> {
        let exe = locate_exe().ok_or("没找到 paddle_ocr.exe（把 resources/paddle_ocr 放到程序旁边）")?;
        let cache = cache_dir().ok_or("无法创建 ASCII 模型缓存目录（%ProgramData%\\AquaMap\\paddlex）")?;
        let seed = seed_models(&cache);
        let tmp = std::env::temp_dir().join("AquaMap-ocr");
        let _ = std::fs::create_dir_all(&tmp);
        eprintln!("[ocr] 启动 {}（{seed}）", exe.display());
        let t0 = Instant::now();

        let mut child = Command::new(&exe)
            .current_dir(exe.parent().unwrap_or(Path::new(".")))
            .env("PADDLE_PDX_CACHE_HOME", &cache)
            .env("PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK", "True")
            .env("TMP", &tmp)
            .env("TEMP", &tmp)
            .env("TMPDIR", &tmp)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("启动 OCR 进程失败：{e}"))?;

        // stderr：先当作"就绪信号"，就绪后继续排空避免管道写满
        let mut stderr = child.stderr.take().unwrap();
        let (tx, rx) = mpsc::channel::<String>();
        std::thread::spawn(move || {
            let mut buf = [0u8; 2048];
            let mut tail = String::new();
            loop {
                match stderr.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let s = String::from_utf8_lossy(&buf[..n]).to_string();
                        let _ = tx.send(s.clone());
                        tail.push_str(&s);
                        if tail.len() > 4000 {
                            let cut = tail.len() - 4000;
                            tail = tail[cut..].to_string();
                        }
                    }
                    Err(_) => break,
                }
            }
        });

        // stdout：逐行读，交给请求方
        let stdout = child.stdout.take().unwrap();
        let (ltx, lrx) = mpsc::channel::<String>();
        std::thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines() {
                match line {
                    Ok(l) => {
                        if ltx.send(l).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });

        let child = Arc::new(Mutex::new(child));
        let deadline = Instant::now() + Duration::from_secs(90);
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                let _ = child.lock().map(|mut c| c.kill());
                return Err(format!("90 秒内没等到 ready（{seed}）"));
            }
            match rx.recv_timeout(left) {
                Ok(s) => {
                    if s.contains("ready") {
                        eprintln!("[ocr] 就绪，用时 {} ms", t0.elapsed().as_millis());
                        break;
                    }
                    if s.contains("MODEL_LOAD_FAIL") {
                        let msg = Regex::new(r"MODEL_LOAD_FAIL:?\s*([^\r\n]*)")
                            .ok()
                            .and_then(|re| re.captures(&s).map(|c| c[1].trim().to_string()))
                            .unwrap_or_default();
                        let _ = child.lock().map(|mut c| c.kill());
                        return Err(format!("模型加载失败：{msg}（{seed}）"));
                    }
                }
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => {
                    return Err(format!("OCR 进程提前退出（{seed}）"));
                }
            }
        }

        let stdin = child.lock().unwrap().stdin.take().ok_or("拿不到 OCR stdin")?;
        Ok((
            Ocr {
                stdin,
                lines: lrx,
                child,
            },
            seed,
        ))
    }

    /// 发一行协议命令，收文本（行之间用 \n，去掉结束哨兵）
    pub fn request(&mut self, cmd: &str, timeout: Duration) -> Result<String, String> {
        self.stdin
            .write_all(format!("{cmd}\n").as_bytes())
            .and_then(|_| self.stdin.flush())
            .map_err(|e| format!("写 OCR 失败：{e}"))?;
        let deadline = Instant::now() + timeout;
        let mut out: Vec<String> = Vec::new();
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err("OCR 超时".into());
            }
            match self.lines.recv_timeout(left) {
                Ok(line) => {
                    if let Some(i) = line.find(END_MARK) {
                        let head = line[..i].trim_end().to_string();
                        if !head.is_empty() {
                            out.push(head);
                        }
                        break;
                    }
                    out.push(line);
                }
                Err(RecvTimeoutError::Timeout) => return Err("OCR 超时".into()),
                Err(RecvTimeoutError::Disconnected) => return Err("OCR 进程已退出".into()),
            }
        }
        Ok(out.join("\n").trim().to_string())
    }

    /// 识别文件里的区域（x/y 为相对图片的裁剪原点）
    pub fn file_region(
        &mut self,
        path: &Path,
        x: u32,
        y: u32,
        w: u32,
        h: u32,
    ) -> Result<String, String> {
        let cmd = format!(r#"f "{}" {x} {y} {w} {h}"#, path.display());
        self.request(&cmd, Duration::from_secs(30))
    }
}

impl Drop for Ocr {
    fn drop(&mut self) {
        let _ = self.child.lock().map(|mut c| c.kill());
    }
}

// ---------------------------------------------------------------------------
// 全局单例
// ---------------------------------------------------------------------------

static SERVICE: OnceLock<Mutex<Option<Ocr>>> = OnceLock::new();
static LOG_APP: OnceLock<tauri::AppHandle> = OnceLock::new();

/// 主窗口起来后挂一下 AppHandle，好把重启动作写进 app.log（选 eprintln 在 release 里看不见）
pub fn set_app(app: tauri::AppHandle) {
    let _ = LOG_APP.set(app);
}

fn log(msg: &str) {
    if let Some(app) = LOG_APP.get() {
        crate::commands::app_log(app, msg);
    }
    eprintln!("{msg}");
}

fn cell() -> &'static Mutex<Option<Ocr>> {
    SERVICE.get_or_init(|| Mutex::new(None))
}

/// 子进程是不是已经没了（被任务管理器结束 / 自己崩溃）
fn child_exited(svc: &mut Ocr) -> bool {
    match svc.child.lock() {
        Ok(mut c) => matches!(c.try_wait(), Ok(Some(_))),
        Err(_) => true,
    }
}

/// 丢掉当前进程（Drop 里会 kill，残留的 paddle_ocr.exe 一并收掉）
fn drop_service() {
    if let Ok(mut g) = cell().lock() {
        *g = None;
    }
}

pub fn ensure() -> Result<String, String> {
    let mut g = cell().lock().unwrap();
    if g.is_none() {
        match Ocr::start() {
            Ok((svc, seed)) => {
                *g = Some(svc);
                return Ok(seed);
            }
            Err(e) => {
                eprintln!("[ocr] 启动失败：{e}");
                return Err(e);
            }
        }
    }
    Ok("已就绪".into())
}

fn recognize_once(cmd: &str) -> Result<String, String> {
    ensure()?;
    let mut g = cell().lock().unwrap();
    let Some(svc) = g.as_mut() else { return Err("OCR 未就绪".into()) };
    if child_exited(svc) {
        // 别对着死进程写管道白等超时，直接交给 recognize() 走重启
        return Err("OCR 进程已退出".into());
    }
    svc.request(cmd, Duration::from_secs(30))
}

/// 全局识别入口：命令 = 协议行（`x y w h` 或 `f "路径" x y w h`）
///
/// 进程是常驻的，但用户可能在任务管理器里把它结束掉、或者它自己崩掉。
/// 以前这里只管"没有就启动一次"，于是进程一没就永久报「写 OCR 失败」，
/// 只能重启整个程序（用户 2026-12-20：「这个不能在关闭 OCR 进程后重新拉起吗」）。
/// 现在：进程没了 / 写管道失败 / 超时 → 丢掉旧进程、重启一次、把这条命令重发一次。
pub fn recognize(cmd: &str) -> Result<String, String> {
    match recognize_once(cmd) {
        Ok(text) => Ok(text),
        Err(first) => {
            log(&format!("[ocr] 识别失败（{first}）-> 重启 OCR 进程后重试"));
            drop_service();
            match recognize_once(cmd) {
                Ok(text) => {
                    log("[ocr] 重启后识别成功");
                    Ok(text)
                }
                Err(second) => Err(format!("{second}（已自动重启一次）")),
            }
        }
    }
}

/// 测试用：模拟"用户在任务管理器里把 paddle_ocr.exe 结束了"
/// （`--ocr-restart-test` 用它验证自动拉起，见 main.rs）
pub fn kill_child_for_test() -> bool {
    let mut g = match cell().lock() {
        Ok(g) => g,
        Err(_) => return false,
    };
    match g.as_mut() {
        None => false,
        Some(svc) => match svc.child.lock() {
            Ok(mut c) => c.kill().is_ok(),
            Err(_) => false,
        },
    }
}

/// 读 PNG 尺寸（IHDR：宽高为 16..24 的大端 u32）
pub fn png_size(path: &Path) -> Option<(u32, u32)> {
    let mut f = std::fs::File::open(path).ok()?;
    let mut head = [0u8; 24];
    f.read_exact(&mut head).ok()?;
    let w = u32::from_be_bytes([head[16], head[17], head[18], head[19]]);
    let h = u32::from_be_bytes([head[20], head[21], head[22], head[23]]);
    Some((w, h))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_png_size() {
        // 1x1 透明 PNG（标准样例）
        let p = std::env::temp_dir().join("aq-ocr-size.png");
        let png: [u8; 67] = [
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
            0x00, 0x1F, 0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x44, 0x41, 0x54, 0x78,
            0x9C, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
            0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
        ];
        std::fs::write(&p, png).unwrap();
        assert_eq!(png_size(&p), Some((1, 1)));
    }

    #[test]
    fn end_mark_splits_last_line() {
        // 哨兵可能贴在最后一行后面，必须把它剥掉
        let line = "AK-74N__OCR_END__";
        let i = line.find(END_MARK).unwrap();
        assert_eq!(&line[..i], "AK-74N");
    }
}
