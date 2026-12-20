//! 构建脚本。
//!
//! `tauri_build::build()` 负责嵌入 Windows 清单/资源与权限清单 —— **不能删**：
//! 2026-12-20 为了加"构建时间"把这里整个覆盖成纯计算脚本，release 版就变成
//! 启动即退出（0xC0000139，缺嵌入清单，加载阶段就挂），debug 反而看不出问题。
//!
//! 另外把"编译这一刻"写进环境变量，给设置页那行"构建 …"用（Electron 版的 buildStamp）。
//! 只算 UTC，并在字符串里明确标 `UTC`：算本地时间要时区库，不值得为一个展示字段加依赖。

use std::time::{SystemTime, UNIX_EPOCH};

/// Howard Hinnant 的 civil_from_days：从 1970-01-01 起的天数 -> (y, m, d)
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn main() {
    tauri_build::build();

    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    let stamp = format!(
        "{:04}-{:02}-{:02} {:02}:{:02} UTC",
        y,
        m,
        d,
        rem / 3600,
        (rem % 3600) / 60
    );
    println!("cargo:rustc-env=AQUAMAP_BUILD_STAMP={stamp}");
    // 刻意不写 rerun-if-changed：让 cargo 按"包内任意文件变化就重跑"，构建时间才跟得上。
}
