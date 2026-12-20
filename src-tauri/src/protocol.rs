//! 自定义协议 `app://`：只读服务 data 目录（maps-dump.json / maps / tiles / 图标…）。
//!
//! Windows 上 Tauri 把 `app://` 映射成 `http://app.localhost`，页面在
//! `http://tauri.localhost`，属于跨源请求，所以必须带 Access-Control-Allow-Origin。

use crate::state::AppState;
use std::path::{Path, PathBuf};
use tauri::http::{Request, Response, StatusCode};
use tauri::Manager;

fn not_found() -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .header("Access-Control-Allow-Origin", "*")
        .header("Content-Type", "text/plain; charset=utf-8")
        .body(b"404 not found".to_vec())
        .expect("404 response")
}

fn mime_of(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .as_deref()
    {
        Some("json") => "application/json; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("html") => "text/html; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        _ => "application/octet-stream",
    }
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
            if let Ok(b) = u8::from_str_radix(hex, 16) {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

pub fn serve(app: &tauri::AppHandle, request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let raw = request.uri().path().to_string();
    let mut rel = percent_decode(raw.trim_start_matches('/'));
    // app://data/xxx 的 path 是 /data/xxx，数据根本身就是 data，所以剥掉这一层
    if let Some(rest) = rel.strip_prefix("data/") {
        rel = rest.to_string();
    }
    if rel.is_empty() || rel.split('/').any(|s| s == ".." || s.contains('\\')) {
        return not_found();
    }
    let root: PathBuf = app.state::<AppState>().data_root.clone();
    let mut file = root.clone();
    for seg in rel.split('/').filter(|s| !s.is_empty()) {
        file.push(seg);
    }
    if !file.starts_with(&root) {
        return not_found();
    }
    match std::fs::read(&file) {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header("Access-Control-Allow-Origin", "*")
            .header("Content-Type", mime_of(&file))
            .header("Cache-Control", "no-cache")
            .body(bytes)
            .unwrap_or_else(|_| not_found()),
        Err(_) => not_found(),
    }
}
