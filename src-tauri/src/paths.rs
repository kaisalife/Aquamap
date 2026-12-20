//! 目录约定：数据根（含 maps-dump.json）与可写数据目录（settings/annotations）。

use std::path::PathBuf;

pub fn exe_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|x| x.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."))
}

/// 编译期记下的 src-tauri 绝对路径，用于在源码树里回退找数据。
pub fn manifest_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

/// data 根目录：里面有 maps-dump.json / maps/ / tiles/ / item-icons/。
///
/// 查找顺序：
///   1. 环境变量 AQUAMAP_DATA
///   2. exe 旁边的 data\
///   3. exe 旁边 Aquamap_data\data\（个别绿色包布局）
///   4. 源码树 ../../Aquamap/data（cargo run 开发时）
pub fn data_root() -> PathBuf {
    let mut cands: Vec<PathBuf> = Vec::new();
    if let Ok(v) = std::env::var("AQUAMAP_DATA") {
        if !v.trim().is_empty() {
            cands.push(PathBuf::from(v.trim()));
        }
    }
    cands.push(exe_dir().join("data"));
    cands.push(exe_dir().join("Aquamap_data").join("data"));
    cands.push(
        manifest_dir()
            .join("..")
            .join("..")
            .join("Aquamap")
            .join("data"),
    );
    for c in &cands {
        if c.join("maps-dump.json").is_file() {
            return c.clone();
        }
    }
    cands.into_iter().next().unwrap_or_else(|| PathBuf::from("data"))
}

/// 可写目录：settings.json / annotations.json / app.log。
///
///   - AQUAMAP_APPDATA 优先
///   - 开发态（exe 在 target\ 下）落到 Aquamap-Tauri\.appdata，cargo clean 不会清掉
///   - 发布态落到 exe 旁边的 aquamap-data\
pub fn app_data_root() -> PathBuf {
    if let Ok(v) = std::env::var("AQUAMAP_APPDATA") {
        if !v.trim().is_empty() {
            return PathBuf::from(v.trim());
        }
    }
    let exe = exe_dir();
    let in_target = exe
        .components()
        .any(|c| c.as_os_str().to_string_lossy().eq_ignore_ascii_case("target"));
    let p = if in_target {
        manifest_dir().join("..").join(".appdata")
    } else {
        exe.join("aquamap-data")
    };
    let _ = std::fs::create_dir_all(&p);
    p
}

pub fn is_dir(p: &str) -> bool {
    std::fs::metadata(p).map(|m| m.is_dir()).unwrap_or(false)
}
