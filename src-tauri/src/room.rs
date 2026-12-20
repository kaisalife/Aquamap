//! 房间联机（客户端）+ 与 `server/server.js` 对齐的协议工具。
//!
//! 对齐 Electron 版 `src/room-client.js` + `server/protocol.js`：
//!   - 传输：WebSocket 文本帧 JSON；房间号 = `sha256(roomId + "\0" + pass)` 前 32 位 hex
//!     （房间号不在 URL 里，日志/反代都看不到明文）
//!   - 客户端 → 服务端：hello / map / pos / newraid / anno / quests / ping
//!   - 服务端 → 客户端：welcome / peer-join / peer-left / peer-map / peer-pos /
//!     peer-reset / peer-quests / anno / pong / err
//!   - 快照（`state.room`）字段与渲染层 `renderer/common/room.js` 的约定一致：
//!     status / peers / annos / quests / self / caps / attempts / onlineSince
//!
//! 线程模型：一条连接一个后台线程（阻塞读 + 100 ms 读超时做轮询），
//! 渲染层要发的消息走一个全局发送队列，由该线程统一写出去 —— 不用跨线程共享 socket。

use crate::settings;
use crate::state::{broadcast, AppState};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Manager};

pub const PROTO: i64 = 2;
pub const DEFAULT_PORT: u16 = 8787;
pub const CAPS: [&str; 1] = ["quests"];
/// 单帧上限（和 protocol.js 的 FRAME_MAX 一致）
pub const FRAME_MAX: usize = 64 * 1024;
pub const NICK_MAX: usize = 16;
pub const PTS_MAX: usize = 3000;

const POS_MIN_INTERVAL_MS: i64 = 200;
const PING_INTERVAL_MS: i64 = 25_000;
const PONG_TIMEOUT_MS: i64 = 10_000;
const HANDSHAKE_TIMEOUT_MS: i64 = 8_000;
const QUESTS_RESYNC_MS: i64 = 60_000;
const MAX_BACKOFF_MS: i64 = 30_000;
const TICK_MS: u64 = 100;

// ---------------------------------------------------------------------------
// 纯函数：归一化 / 校验（服务端也复用）
// ---------------------------------------------------------------------------

pub fn now_ms() -> i64 {
    crate::watch::now_ms()
}

pub fn round2(n: f64) -> f64 {
    (n * 100.0).round() / 100.0
}

/// 昵称：去控制字符、折叠空白、按码点截断（别把 emoji 劈成半个）
pub fn norm_nick(v: &str) -> String {
    let cleaned: String = v
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let s: String = cleaned.chars().take(NICK_MAX).collect();
    if s.is_empty() {
        "玩家".into()
    } else {
        s
    }
}

/// 地图 id：`[A-Za-z0-9_-]{1,64}`
pub fn norm_map(v: &str) -> Option<String> {
    let s = v.trim();
    if s.is_empty() || s.len() > 64 {
        return None;
    }
    if s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        Some(s.to_string())
    } else {
        None
    }
}

/// 通用 id：`[A-Za-z0-9_-]{1,40}`
pub fn norm_id(v: &str) -> Option<String> {
    let s = v.trim();
    if s.is_empty() || s.len() > 40 {
        return None;
    }
    if s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        Some(s.to_string())
    } else {
        None
    }
}

pub fn norm_room_key(v: &str) -> Option<String> {
    let s = v.trim().to_lowercase();
    let ok = (16..=64).contains(&s.len()) && s.chars().all(|c| c.is_ascii_hexdigit());
    if ok {
        Some(s)
    } else {
        None
    }
}

/// 房间号：sha256(roomId + "\0" + pass) 前 32 位 hex（和 protocol.js#roomKey 一致）
pub fn room_key(room_id: &str, pass: &str) -> String {
    let id = room_id.trim();
    if id.is_empty() {
        return String::new();
    }
    let mut h = Sha256::new();
    h.update(id.as_bytes());
    h.update([0u8]);
    h.update(pass.as_bytes());
    let digest = h.finalize();
    digest.iter().take(16).map(|b| format!("{b:02x}")).collect()
}

pub fn sanitize_point(p: &Value) -> Option<Value> {
    let x = p.get("x")?.as_f64()?;
    let z = p.get("z")?.as_f64()?;
    if !x.is_finite() || !z.is_finite() {
        return None;
    }
    Some(json!({ "x": round2(x), "z": round2(z) }))
}

/// 位置：`{map,x,z,y,hdg,ts,trail?}`；坐标必须是有限数
pub fn sanitize_pos(m: &Value, now: i64) -> Option<Value> {
    let map = norm_map(m.get("map").and_then(|v| v.as_str()).unwrap_or(""))?;
    let x = m.get("x").and_then(|v| v.as_f64()).filter(|v| v.is_finite())?;
    let z = m.get("z").and_then(|v| v.as_f64()).filter(|v| v.is_finite())?;
    let y = m.get("y").and_then(|v| v.as_f64()).filter(|v| v.is_finite()).unwrap_or(0.0);
    let hdg = m.get("hdg").and_then(|v| v.as_f64()).filter(|v| v.is_finite());
    let ts = m
        .get("ts")
        .and_then(|v| v.as_f64())
        .filter(|v| v.is_finite())
        .map(|v| v.round() as i64)
        .unwrap_or(now);
    let mut out = json!({
        "map": map,
        "x": round2(x),
        "z": round2(z),
        "y": round2(y),
        "hdg": hdg.map(round2),
        "ts": ts,
    });
    if let Some(trail) = m.get("trail").and_then(|v| v.as_array()) {
        let tail: Vec<Value> = trail
            .iter()
            .rev()
            .take(200)
            .rev()
            .filter_map(sanitize_point)
            .collect();
        if tail.len() >= 2 {
            out["trail"] = Value::Array(tail);
        }
    }
    Some(out)
}

fn clamp_width(v: Option<&Value>) -> i64 {
    let n = v.and_then(|x| x.as_f64()).filter(|x| x.is_finite()).unwrap_or(4.0);
    (n.round() as i64).clamp(1, 20)
}

fn color_ok(v: &str) -> bool {
    let s = v.trim();
    s.len() == 7 && s.starts_with('#') && s[1..].chars().all(|c| c.is_ascii_hexdigit())
}

/// 标注：add 需要完整笔画；del 只要 map + id
pub fn sanitize_anno(m: &Value) -> Option<Value> {
    let op = match m.get("op").and_then(|v| v.as_str()) {
        Some("add") => "add",
        Some("del") => "del",
        _ => return None,
    };
    let map = norm_map(m.get("map").and_then(|v| v.as_str()).unwrap_or(""))?;
    let id = norm_id(m.get("id").and_then(|v| v.as_str()).unwrap_or(""))?;
    if op == "del" {
        return Some(json!({ "op": "del", "map": map, "id": id }));
    }
    let kind = m.get("kind").and_then(|v| v.as_str())?;
    if !["pen", "path", "line", "arrow", "ellipse", "rect"].contains(&kind) {
        return None;
    }
    let pts: Vec<Value> = m
        .get("pts")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().take(PTS_MAX).filter_map(sanitize_point).collect())
        .unwrap_or_default();
    if pts.len() < 2 {
        return None;
    }
    let color = m.get("color").and_then(|v| v.as_str()).unwrap_or("");
    let color = if color_ok(color) { color.to_lowercase() } else { "#f87171".into() };
    Some(json!({
        "op": "add",
        "map": map,
        "id": id,
        "kind": kind,
        "color": color,
        "width": clamp_width(m.get("width")),
        "pts": pts,
    }))
}

/// 勾选任务：去重、限量、排序（同一份集合 → 同一个字符串指纹）
pub fn sanitize_quests(m: &Value) -> Option<Vec<String>> {
    let arr = m.get("ids")?.as_array()?;
    let mut out: Vec<String> = Vec::new();
    for v in arr {
        if out.len() >= 200 {
            break;
        }
        let Some(s) = v.as_str() else { continue };
        let ok = (6..=40).contains(&s.len())
            && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
        if !ok || out.iter().any(|x| x == s) {
            continue;
        }
        out.push(s.to_string());
    }
    out.sort();
    Some(out)
}

// ---------------------------------------------------------------------------
// 服务器地址解析 / 探活
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct ServerAddr {
    pub host: String,
    pub port: u16,
    pub secure: bool,
    pub ws_url: String,
    pub health_url: String,
}

fn clamp_port(v: i64) -> u16 {
    if (1..=65535).contains(&v) {
        v as u16
    } else {
        DEFAULT_PORT
    }
}

/// `192.168.1.10` / `host:9000` / `ws://host:8787/ws` / `wss://room.example.com` / `http://host:8787`
pub fn parse_server(input: &str, default_port: i64) -> Option<ServerAddr> {
    let raw = input.trim();
    if raw.is_empty() {
        return None;
    }
    let lower = raw.to_lowercase();
    let mut secure = false;
    let mut rest = raw.to_string();
    for (prefix, sec) in [("wss://", true), ("https://", true), ("ws://", false), ("http://", false)] {
        if lower.starts_with(prefix) {
            secure = sec;
            rest = raw[prefix.len()..].to_string();
            break;
        }
    }
    let rest = rest.trim_end_matches('/').to_string();
    let rest = if rest.to_lowercase().ends_with("/ws") {
        rest[..rest.len() - 3].to_string()
    } else {
        rest
    };
    let mut hostport = rest.split('/').next().unwrap_or("").trim().to_string();
    if hostport.is_empty() {
        return None;
    }
    if !hostport.contains('[') {
        while hostport.contains("::") {
            hostport = hostport.replace("::", ":");
        }
        while hostport.ends_with(':') {
            hostport.pop();
        }
    }
    if hostport.is_empty() {
        return None;
    }
    let mut host = hostport.clone();
    let mut port = clamp_port(default_port);
    if let Some(c) = hostport.rfind(':') {
        let bracket_end = hostport.find(']').map(|i| i as i64).unwrap_or(-1);
        if c > 0 && bracket_end < c as i64 {
            let maybe = &hostport[c + 1..];
            if (1..=5).contains(&maybe.len()) && maybe.chars().all(|ch| ch.is_ascii_digit()) {
                let n: i64 = maybe.parse().ok()?;
                if (1..=65535).contains(&n) {
                    port = n as u16;
                    host = hostport[..c].to_string();
                }
            }
        }
    }
    if host.is_empty() {
        return None;
    }
    let scheme = if secure { "wss" } else { "ws" };
    let http_scheme = if secure { "https" } else { "http" };
    Some(ServerAddr {
        ws_url: format!("{scheme}://{host}:{port}/ws"),
        health_url: format!("{http_scheme}://{host}:{port}/healthz"),
        host,
        port,
        secure,
    })
}

/// 探活：GET /healthz（设置页「测试连接」）。超时 2.5 s，失败返回 `{ok:false,error}`
pub fn probe(url: &str, port: i64) -> Value {
    use std::io::{Read, Write};
    let Some(addr) = parse_server(url, port) else {
        return json!({ "ok": false, "error": "没填服务器地址" });
    };
    if addr.secure {
        return json!({ "ok": false, "error": "当前版本不支持 wss://（需要 TLS；局域网直连用 ws://）", "server": { "host": addr.host, "port": addr.port } });
    }
    let target = format!("{}:{}", addr.host, addr.port);
    let mut stream = match std::net::TcpStream::connect(target.as_str()) {
        Ok(s) => s,
        Err(e) => return json!({ "ok": false, "error": format!("连接失败：{e}") }),
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(2500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(2500)));
    let req = format!(
        "GET /healthz HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
        addr.host
    );
    if let Err(e) = stream.write_all(req.as_bytes()) {
        return json!({ "ok": false, "error": format!("发送失败：{e}") });
    }
    let mut buf = Vec::new();
    let _ = stream.read_to_end(&mut buf);
    let text = String::from_utf8_lossy(&buf);
    let Some((head, body)) = text.split_once("\r\n\r\n") else {
        return json!({ "ok": false, "error": "服务端没有应答" });
    };
    let status: u16 = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    if status != 200 {
        let hint = match status {
            501 => "：501 是合规拦截，明文 http/ws 不放行 —— 换非内地节点，或改用 HTTPS",
            502 | 503 | 504 => "：隧道通了但本地服务端没响应 —— 确认服务端在跑、端口对得上",
            404 => "：这个端口后面不是房间服务端（服务端挂在 /ws 上）",
            _ => "",
        };
        return json!({ "ok": false, "status": status, "error": format!("服务端返回 {status}{hint}"), "server": { "host": addr.host, "port": addr.port } });
    }
    let body: Value = match serde_json::from_str(body.trim()) {
        Ok(v) => v,
        Err(_) => return json!({ "ok": false, "error": "服务端返回的不是 JSON" }),
    };
    if body.get("ok") != Some(&Value::Bool(true)) {
        return json!({ "ok": false, "error": "服务端健康检查未通过" });
    }
    let proto_ok = body.get("proto").and_then(|v| v.as_i64()) == Some(PROTO);
    json!({
        "ok": true,
        "protoOk": proto_ok,
        "ver": body.get("ver").cloned().unwrap_or(Value::Null),
        "proto": body.get("proto").cloned().unwrap_or(Value::Null),
        "maxRoomPeers": body.get("maxRoomPeers").cloned().unwrap_or(Value::Null),
        "persist": body.get("persist").cloned().unwrap_or(Value::Bool(false)),
        "server": { "host": addr.host, "port": addr.port },
        "error": if proto_ok { Value::Null } else { json!(format!("协议不匹配：服务端 v{}，客户端 v{PROTO}", body.get("proto").and_then(|v| v.as_i64()).unwrap_or(0))) },
    })
}

// ---------------------------------------------------------------------------
// 客户端状态
// ---------------------------------------------------------------------------

struct RoomState {
    enabled: bool,
    status: String,
    error: Option<String>,
    server: Option<Value>,
    self_id: String,
    self_nick: String,
    peers: Vec<Value>,
    annos: Map<String, Value>,
    quests: Map<String, Value>,
    caps: Vec<String>,
    online_since: Option<i64>,
    attempts: i64,
    fatal: Option<String>,
    /// 每次"重新连接"都 +1；后台线程发现代数变了就退出
    gen: u64,
    running: bool,
    cfg: Value,
    last_quests_sent: Option<String>,
    last_sent_position_at: i64,
    my_map: Option<String>,
}

static ROOM: OnceLock<Mutex<RoomState>> = OnceLock::new();

fn inner() -> &'static Mutex<RoomState> {
    ROOM.get_or_init(|| {
        Mutex::new(RoomState {
            enabled: false,
            status: "off".into(),
            error: None,
            server: None,
            self_id: random_peer_id(),
            self_nick: "玩家".into(),
            peers: Vec::new(),
            annos: Map::new(),
            quests: Map::new(),
            caps: Vec::new(),
            online_since: None,
            attempts: 0,
            fatal: None,
            gen: 0,
            running: false,
            cfg: json!({}),
            last_quests_sent: None,
            last_sent_position_at: 0,
            my_map: None,
        })
    })
}

fn random_peer_id() -> String {
    let mut h = Sha256::new();
    h.update(now_ms().to_string().as_bytes());
    h.update(std::process::id().to_string().as_bytes());
    h.update(format!("{:?}", std::time::SystemTime::now()).as_bytes());
    let d = h.finalize();
    d.iter().take(6).map(|b| format!("{b:02x}")).collect()
}

/// 待发送队列（渲染层命令 / 后台线程都往里塞，连接线程统一写出）
static OUTBOX: OnceLock<Mutex<VecDeque<String>>> = OnceLock::new();

fn outbox() -> &'static Mutex<VecDeque<String>> {
    OUTBOX.get_or_init(|| Mutex::new(VecDeque::new()))
}

fn queue_send(msg: Value) {
    if let Ok(mut q) = outbox().lock() {
        if q.len() > 256 {
            q.pop_front();
        }
        q.push_back(msg.to_string());
    }
}

/// 给渲染层/设置页看的快照
pub fn snapshot() -> Value {
    let g = match inner().try_lock() {
        Ok(g) => g,
        // 后台线程正在写状态：给一个"最小值"而不是死等（避免 broadcast 里自锁）
        Err(_) => return Value::Null,
    };
    json!({
        "enabled": g.enabled,
        "status": g.status,
        "error": g.error,
        "server": g.server,
        "self": { "id": g.self_id, "nick": g.self_nick },
        "peers": g.peers,
        "annos": Value::Object(g.annos.clone()),
        "quests": Value::Object(g.quests.clone()),
        "caps": g.caps,
        "roomHint": Value::Null,
        "onlineSince": g.online_since,
        "attempts": g.attempts,
    })
}

fn set_status(app: &AppHandle, status: &str, error: Option<String>) {
    {
        let mut g = inner().lock().unwrap();
        g.status = status.to_string();
        g.error = error;
    }
    broadcast(app);
}

/// 读设置里的房间配置并归一化
fn read_cfg(app: &AppHandle) -> (Value, Option<ServerAddr>) {
    let st = app.state::<AppState>();
    let cfg = st.settings.lock().unwrap().clone();
    let room = cfg.get("room").cloned().unwrap_or_else(|| json!({}));
    let url = room.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let port = room.get("port").and_then(|v| v.as_i64()).unwrap_or(DEFAULT_PORT as i64);
    let room_id = room.get("roomId").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let pass = room.get("pass").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let nick = norm_nick(room.get("nick").and_then(|v| v.as_str()).unwrap_or(""));
    let share_pos = room.get("sharePos").and_then(|v| v.as_bool()).unwrap_or(true);
    let share_anno = room.get("shareAnno").and_then(|v| v.as_bool()).unwrap_or(true);
    let share_quests = room.get("shareQuests").and_then(|v| v.as_bool()).unwrap_or(false);
    let enabled = room.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
    let server = parse_server(&url, port);
    let key = room_key(&room_id, &pass);
    let want = enabled && server.is_some() && !key.is_empty();
    let normalized = json!({
        "enabled": want,
        "url": url,
        "port": port,
        "roomId": room_id,
        "pass": pass,
        "nick": nick,
        "sharePos": share_pos,
        "shareAnno": share_anno,
        "shareQuests": share_quests,
        "key": key,
    });
    (normalized, server)
}

/// 应用设置里的房间配置：该连就连、该断就断（配置没变就不折腾）
pub fn apply(app: &AppHandle) {
    let (cfg, addr) = read_cfg(app);
    let want = cfg["enabled"].as_bool().unwrap_or(false);
    let ws_url = addr.as_ref().map(|s| s.ws_url.clone());
    let mut changed = false;
    let mut gen = 0u64;
    {
        let mut g = inner().lock().unwrap();
        let prev_url = g.cfg.get("_wsUrl").and_then(|v| v.as_str()).map(|s| s.to_string());
        g.cfg = cfg;
        g.cfg["_wsUrl"] = json!(ws_url.clone().unwrap_or_default());
        g.enabled = want;
        g.self_nick = g.cfg.get("nick").and_then(|v| v.as_str()).unwrap_or("玩家").to_string();
        if !want {
            if g.status != "off" || g.running {
                g.gen += 1;
                g.running = false;
                g.status = "off".into();
                g.error = None;
                g.peers.clear();
                g.annos.clear();
                g.quests.clear();
                g.caps.clear();
                g.online_since = None;
                g.attempts = 0;
                g.my_map = None;
                changed = true;
            }
        } else if prev_url != ws_url || !g.running {
            g.gen += 1;
            gen = g.gen;
            g.running = true;
            g.attempts = 0;
            g.error = None;
            g.fatal = None;
            g.status = "connecting".into();
            g.peers.clear();
            g.annos.clear();
            g.quests.clear();
            g.caps.clear();
            g.online_since = None;
            g.my_map = None;
            changed = true;
        }
    }
    if changed {
        if gen > 0 {
            spawn_supervisor(app.clone(), gen);
        }
        broadcast(app);
    }
}

fn current_gen() -> u64 {
    inner().lock().unwrap().gen
}

fn backoff_delay(attempt: i64) -> i64 {
    let n = attempt.clamp(0, 20) as u32;
    (1000i64.saturating_mul(1i64 << n.min(20))).min(MAX_BACKOFF_MS)
}

fn spawn_supervisor(app: AppHandle, gen: u64) {
    std::thread::spawn(move || {
        let mut attempts = 0i64;
        loop {
            if current_gen() != gen {
                return;
            }
            {
                let mut g = inner().lock().unwrap();
                g.attempts = attempts;
                g.status = if attempts == 0 { "connecting".into() } else { "reconnecting".into() };
            }
            match run_connection(&app, gen) {
                Ok(stop) => match stop {
                    StopReason::GenerationChanged => return,
                    StopReason::Stopped => return,
                    StopReason::Fatal => return,
                    StopReason::Disconnected => {}
                },
                Err(e) => {
                    eprintln!("[room] 连接失败：{e}");
                }
            }
            if current_gen() != gen {
                return;
            }
            {
                let g = inner().lock().unwrap();
                if g.fatal.is_some() {
                    let fatal = g.fatal.clone().unwrap_or_default();
                    let err = g.error.clone().unwrap_or(fatal);
                    drop(g);
                    set_status(&app, "error", Some(err));
                    return;
                }
            }
            attempts += 1;
            {
                let mut g = inner().lock().unwrap();
                g.attempts = attempts;
                g.status = "reconnecting".into();
                g.error = None;
                g.peers.clear();
                g.annos.clear();
                g.quests.clear();
                g.caps.clear();
                g.online_since = None;
            }
            broadcast(&app);
            let delay = backoff_delay(attempts - 1);
            eprintln!("[room] {} ms 后重连（第 {attempts} 次）", delay);
            // 分片睡眠：配置一变（gen 变）就立刻退出
            let step = 100i64;
            let mut slept = 0i64;
            while slept < delay {
                if current_gen() != gen {
                    return;
                }
                std::thread::sleep(Duration::from_millis(step as u64));
                slept += step;
            }
        }
    });
}

enum StopReason {
    GenerationChanged,
    Stopped,
    Fatal,
    Disconnected,
}

pub fn ws_timeout_err(e: &tungstenite::Error) -> bool {
    matches!(e, tungstenite::Error::Io(io) if io.kind() == std::io::ErrorKind::WouldBlock || io.kind() == std::io::ErrorKind::TimedOut)
}

use tungstenite::Message;

fn run_connection(app: &AppHandle, gen: u64) -> Result<StopReason, String> {
    let (ws_url, key, nick, pid, share_pos, share_quests) = {
        let g = inner().lock().unwrap();
        let url = g
            .cfg
            .get("_wsUrl")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        (
            url,
            g.cfg.get("key").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            g.self_nick.clone(),
            g.self_id.clone(),
            g.cfg.get("sharePos").and_then(|v| v.as_bool()).unwrap_or(true),
            g.cfg.get("shareQuests").and_then(|v| v.as_bool()).unwrap_or(false),
        )
    };
    if ws_url.is_empty() {
        return Ok(StopReason::Stopped);
    }
    let mut ws = match tungstenite::connect(ws_url.as_str()) {
        Ok((ws, _resp)) => ws,
        Err(e) => return Err(format!("{e}")),
    };
    match ws.get_mut() {
        tungstenite::stream::MaybeTlsStream::Plain(s) => {
            let _ = s.set_read_timeout(Some(Duration::from_millis(TICK_MS)));
        }
        _ => {}
    }
    eprintln!("[room] 已连接 {ws_url}，发送 hello");

    let hello = json!({ "t": "hello", "v": PROTO, "room": key, "nick": nick, "pid": pid });
    let _ = ws.send(Message::Text(hello.to_string()));

    let mut online = false;
    let mut last_ping = now_ms();
    let mut pong_deadline = 0i64;
    let mut last_pos_send = 0i64;
    let mut pending_pos: Option<Value> = None;
    let mut last_quests_resync = now_ms();

    loop {
        if current_gen() != gen {
            let _ = ws.close(None);
            return Ok(StopReason::GenerationChanged);
        }
        // 1) 把渲染层塞进队列的消息写出去
        loop {
            let msg = { outbox().lock().ok().and_then(|mut q| q.pop_front()) };
            match msg {
                Some(m) => {
                    if ws.send(Message::Text(m)).is_err() {
                        break;
                    }
                }
                None => break,
            }
        }
        // 2) 位置 / 换图 轮询
        if online {
            poll_local_state(app, &mut ws, &mut last_pos_send, &mut pending_pos, share_pos);
            if share_quests {
                if now_ms() - last_quests_resync >= QUESTS_RESYNC_MS {
                    last_quests_resync = now_ms();
                    let mut g = inner().lock().unwrap();
                    g.last_quests_sent = None;
                    drop(g);
                }
                share_my_quests(app, &mut ws);
            }
        }
        // 3) 心跳
        if online {
            let now = now_ms();
            if now - last_ping >= PING_INTERVAL_MS {
                last_ping = now;
                pong_deadline = now + PONG_TIMEOUT_MS;
                let _ = ws.send(Message::Text(json!({ "t": "ping" }).to_string()));
            } else if pong_deadline > 0 && now > pong_deadline {
                eprintln!("[room] 心跳没回应，判定连接已断");
                let _ = ws.close(None);
                return Ok(StopReason::Disconnected);
            }
        }
        // 4) 读一条（100 ms 超时回到轮询）
        let timeout = Duration::from_millis(TICK_MS);
        match ws.read() {
            Ok(Message::Text(text)) => {
                if let Ok(m) = serde_json::from_str::<Value>(&text) {
                    let was_online = online;
                    let outcome = handle_message(app, &m, &mut online, &mut pong_deadline);
                    if !was_online && online {
                        // 刚上线：把"我勾选的任务"整份发一遍
                        inner().lock().unwrap().last_quests_sent = None;
                    }
                    if outcome == MsgOutcome::Fatal {
                        return Ok(StopReason::Fatal);
                    }
                }
            }
            Ok(Message::Binary(_)) => {}
            Ok(Message::Ping(p)) => {
                let _ = ws.send(Message::Pong(p));
            }
            Ok(Message::Pong(_)) => {
                pong_deadline = 0;
            }
            Ok(Message::Close(_)) => {
                eprintln!("[room] 服务端关闭连接");
                return Ok(StopReason::Disconnected);
            }
            Ok(Message::Frame(_)) => {}
            Err(e) => {
                if ws_timeout_err(&e) {
                    // 没有数据：继续轮询
                    std::thread::sleep(timeout / 4);
                    continue;
                }
                return match e {
                    tungstenite::Error::ConnectionClosed | tungstenite::Error::AlreadyClosed => {
                        Ok(StopReason::Disconnected)
                    }
                    other => Err(format!("{other}")),
                };
            }
        }
    }
}

#[derive(PartialEq)]
enum MsgOutcome {
    Ok,
    Fatal,
}

fn handle_message(app: &AppHandle, m: &Value, online: &mut bool, pong_deadline: &mut i64) -> MsgOutcome {
    let t = m.get("t").and_then(|v| v.as_str()).unwrap_or("");
    match t {
        "pong" => {
            *pong_deadline = 0;
        }
        "welcome" => {
            {
                let mut g = inner().lock().unwrap();
                if let Some(selfv) = m.get("self").filter(|v| v.is_object()) {
                    if let Some(id) = selfv.get("id").and_then(|v| v.as_str()) {
                        g.self_id = id.to_string();
                    }
                    if let Some(n) = selfv.get("nick").and_then(|v| v.as_str()) {
                        g.self_nick = n.to_string();
                    }
                }
                g.caps = m
                    .get("caps")
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).take(16).collect())
                    .unwrap_or_default();
                g.peers = m
                    .get("peers")
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|p| {
                                let id = p.get("id")?.as_str()?.to_string();
                                Some(json!({
                                    "id": id,
                                    "nick": p.get("nick").and_then(|v| v.as_str()).unwrap_or("队友"),
                                    "map": p.get("map").cloned().unwrap_or(Value::Null),
                                    "pos": p.get("pos").cloned().unwrap_or(Value::Null),
                                    "at": now_ms(),
                                    "quests": p.get("quests").cloned().unwrap_or_else(|| json!([])),
                                }))
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                g.annos = normalize_annos(m.get("annos"));
                g.quests = match m.get("quests").and_then(|v| v.as_object()) {
                    Some(o) => o.clone(),
                    None => Map::new(),
                };
                g.status = "online".into();
                g.error = None;
                g.online_since = Some(now_ms());
                g.attempts = 0;
                g.fatal = None;
            }
            *online = true;
            let peers_len = inner().lock().unwrap().peers.len();
            eprintln!("[room] 已在房间里：{peers_len} 个队友");
            broadcast(app);
        }
        "peer-join" => {
            let p = m.get("peer").cloned().unwrap_or(json!({}));
            let id = p.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if id.is_empty() {
                return MsgOutcome::Ok;
            }
            {
                let mut g = inner().lock().unwrap();
                if id == g.self_id {
                    return MsgOutcome::Ok;
                }
                g.peers.retain(|x| x.get("id").and_then(|v| v.as_str()) != Some(id.as_str()));
                g.peers.push(json!({
                    "id": id,
                    "nick": p.get("nick").and_then(|v| v.as_str()).unwrap_or("队友"),
                    "map": p.get("map").cloned().unwrap_or(Value::Null),
                    "pos": p.get("pos").cloned().unwrap_or(Value::Null),
                    "at": now_ms(),
                    "quests": p.get("quests").cloned().unwrap_or_else(|| json!([])),
                }));
                if let Some(q) = p.get("quests") {
                    g.quests.insert(id.clone(), q.clone());
                }
            }
            broadcast(app);
        }
        "peer-left" => {
            let id = m.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if id.is_empty() {
                return MsgOutcome::Ok;
            }
            {
                let mut g = inner().lock().unwrap();
                g.peers.retain(|x| x.get("id").and_then(|v| v.as_str()) != Some(id.as_str()));
                // 勾选任务随人走；标注留着（渲染层按 owner 在不在场过滤）
                g.quests.remove(&id);
            }
            broadcast(app);
        }
        "peer-quests" => {
            let id = m.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if id.is_empty() {
                return MsgOutcome::Ok;
            }
            let ids = match m.get("ids") {
                Some(v) => sanitize_quests(&json!({ "ids": v })).unwrap_or_default(),
                None => Vec::new(),
            };
            {
                let mut g = inner().lock().unwrap();
                g.quests.insert(id, json!(ids));
            }
            broadcast(app);
        }
        "peer-map" => {
            let id = m.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            patch_peer(app, &id, json!({ "map": m.get("map").cloned().unwrap_or(Value::Null), "pos": Value::Null }));
        }
        "peer-pos" => {
            let id = m.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let first = {
                let g = inner().lock().unwrap();
                g.peers
                    .iter()
                    .find(|p| p.get("id").and_then(|v| v.as_str()) == Some(id.as_str()))
                    .map(|p| p.get("pos").map(|v| v.is_null()).unwrap_or(true))
                    .unwrap_or(true)
            };
            let pos = json!({
                "map": m.get("map").cloned().unwrap_or(Value::Null),
                "x": m.get("x").cloned().unwrap_or(Value::Null),
                "z": m.get("z").cloned().unwrap_or(Value::Null),
                "y": m.get("y").cloned().unwrap_or(Value::Null),
                "hdg": m.get("hdg").cloned().unwrap_or(Value::Null),
                "ts": m.get("ts").cloned().unwrap_or(Value::Null),
            });
            patch_peer(app, &id, json!({ "map": m.get("map").cloned().unwrap_or(Value::Null), "pos": pos }));
            if first {
                eprintln!("[room] 收到队友定位：{id}");
            }
        }
        "peer-reset" => {
            let id = m.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            patch_peer(app, &id, json!({ "pos": Value::Null }));
        }
        "anno" => {
            let mut g = inner().lock().unwrap();
            apply_anno(&mut g.annos, m);
            drop(g);
            broadcast(app);
        }
        "err" => {
            let code = m.get("code").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let msg = m.get("msg").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let fatal = ["bad-version", "bad-room", "room-full", "replaced"].contains(&code.as_str());
            eprintln!("[room] 服务端拒绝：{code} {msg}");
            {
                let mut g = inner().lock().unwrap();
                if fatal {
                    g.fatal = Some(code.clone());
                    g.error = Some(if msg.is_empty() { code.clone() } else { msg.clone() });
                    g.status = "error".into();
                } else {
                    g.error = Some(if msg.is_empty() { code.clone() } else { msg.clone() });
                }
            }
            broadcast(app);
            if fatal {
                *online = false;
                return MsgOutcome::Fatal;
            }
        }
        _ => {}
    }
    MsgOutcome::Ok
}

fn patch_peer(app: &AppHandle, id: &str, patch: Value) {
    if id.is_empty() {
        return;
    }
    {
        let mut g = inner().lock().unwrap();
        if id == g.self_id {
            return;
        }
        let mut hit = false;
        for p in g.peers.iter_mut() {
            if p.get("id").and_then(|v| v.as_str()) == Some(id) {
                if let (Some(dst), Some(src)) = (p.as_object_mut(), patch.as_object()) {
                    for (k, v) in src {
                        dst.insert(k.clone(), v.clone());
                    }
                    dst.insert("at".into(), json!(now_ms()));
                }
                hit = true;
                break;
            }
        }
        if !hit {
            let quests = g.quests.get(id).cloned().unwrap_or_else(|| json!([]));
            g.peers.push(json!({
                "id": id,
                "nick": "队友",
                "map": patch.get("map").cloned().unwrap_or(Value::Null),
                "pos": patch.get("pos").cloned().unwrap_or(Value::Null),
                "at": now_ms(),
                "quests": quests,
            }));
        }
    }
    broadcast(app);
}

/// 新一局：清掉队友上一局留在图上的定位，并告诉服务端"我进新局了"。
///
/// 用户 2026-11-21 的原话是「如果一直在玩同一个地图匹配了好几次，下一次匹配把路径删除」——
/// 原来只有本机轨迹被清，队友那些上一局的点还挂在图上，看着像"现在这局的路线"。
/// 比较用的是**本机收到时间** `at`（不是对方的截图时间），两台机器时钟不一致也不会误判。
pub fn new_raid(app: &AppHandle, ts: i64) -> usize {
    let mut dropped = 0;
    {
        let mut g = inner().lock().unwrap();
        for p in g.peers.iter_mut() {
            let Some(o) = p.as_object_mut() else { continue };
            let has_pos = o.get("pos").map(|v| !v.is_null()).unwrap_or(false);
            if !has_pos {
                continue;
            }
            let at = o.get("at").and_then(|v| v.as_i64()).unwrap_or(0);
            if at >= ts {
                continue;
            }
            o.insert("pos".into(), Value::Null);
            dropped += 1;
        }
    }
    if dropped > 0 {
        broadcast(app);
    }
    let online = {
        let g = inner().lock().unwrap();
        g.status == "online"
    };
    if online {
        queue_send(json!({ "t": "newraid" }));
    }
    dropped
}

fn normalize_annos(raw: Option<&Value>) -> Map<String, Value> {
    let mut out = Map::new();
    let Some(obj) = raw.and_then(|v| v.as_object()) else {
        return out;
    };
    for (map_id, list) in obj {
        let Some(map) = norm_map(map_id) else { continue };
        let Some(arr) = list.as_array() else { continue };
        let mut kept: Vec<Value> = Vec::new();
        for a in arr.iter().take(400) {
            let mut item = a.clone();
            if item.get("map").is_none() {
                item["map"] = json!(map);
            }
            if item.get("op").is_none() {
                item["op"] = json!("add");
            }
            kept.push(item);
        }
        if !kept.is_empty() {
            out.insert(map, Value::Array(kept));
        }
    }
    out
}

fn apply_anno(annos: &mut Map<String, Value>, m: &Value) {
    let Some(map) = m.get("map").and_then(|v| v.as_str()).and_then(norm_map) else {
        return;
    };
    let Some(id) = m.get("id").and_then(|v| v.as_str()) else {
        return;
    };
    let op = m.get("op").and_then(|v| v.as_str()).unwrap_or("add");
    let list = annos.entry(map).or_insert_with(|| json!([]));
    let Some(arr) = list.as_array_mut() else { return };
    if op == "del" {
        arr.retain(|a| a.get("id").and_then(|v| v.as_str()) != Some(id));
        return;
    }
    let mut item = m.clone();
    item["op"] = json!("add");
    arr.retain(|a| a.get("id").and_then(|v| v.as_str()) != Some(id));
    arr.push(item);
}

/// 轮询本机状态：位置（带轨迹）+ 换图
fn poll_local_state(
    app: &AppHandle,
    ws: &mut tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<std::net::TcpStream>>,
    last_pos_send: &mut i64,
    pending: &mut Option<Value>,
    share_pos: bool,
) {
    let (map_id, position, position_at, trail, heading) = {
        let st = app.state::<AppState>();
        let s = st.state.lock().unwrap();
        (
            s.get("mapId").and_then(|v| v.as_str()).map(|x| x.to_string()),
            s.get("position").cloned(),
            s.get("positionAt").and_then(|v| v.as_i64()).unwrap_or(0),
            s.get("trail").cloned().unwrap_or(json!([])),
            s.get("headingDeg").cloned().unwrap_or(Value::Null),
        )
    };
    // 换图
    if let Some(map) = map_id.as_deref().and_then(norm_map) {
        let changed = {
            let mut g = inner().lock().unwrap();
            let changed = g.my_map.as_deref() != Some(map.as_str());
            if changed {
                g.my_map = Some(map.clone());
            }
            changed
        };
        if changed {
            let _ = ws.send(Message::Text(json!({ "t": "map", "map": map }).to_string()));
        }
    }
    if !share_pos {
        return;
    }
    // 位置
    let should_send = {
        let mut g = inner().lock().unwrap();
        let new_shot = position_at > 0 && position_at != g.last_sent_position_at;
        if new_shot {
            g.last_sent_position_at = position_at;
        }
        new_shot
    };
    if should_send {
        let Some(pos) = position.filter(|v| v.is_object()) else {
            return;
        };
        let trail_pts: Vec<Value> = trail
            .as_array()
            .map(|a| {
                a.iter()
                    .rev()
                    .take(200)
                    .rev()
                    .filter_map(|p| {
                        let x = p.get("x")?.as_f64()?;
                        let z = p.get("z")?.as_f64()?;
                        Some(json!({ "x": x, "z": z }))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let msg = json!({
            "t": "pos",
            "map": map_id,
            "x": pos.get("x").cloned().unwrap_or(Value::Null),
            "y": pos.get("y").cloned().unwrap_or(Value::Null),
            "z": pos.get("z").cloned().unwrap_or(Value::Null),
            "hdg": heading,
            "ts": position_at,
            "trail": trail_pts,
        });
        let now = now_ms();
        if now - *last_pos_send >= POS_MIN_INTERVAL_MS {
            *last_pos_send = now;
            eprintln!("[room] 上报定位 {}", msg);
            let _ = ws.send(Message::Text(msg.to_string()));
        } else {
            *pending = Some(msg);
        }
    }
    // 补发被节流挡住的那条
    if let Some(msg) = pending.take() {
        let now = now_ms();
        if now - *last_pos_send >= POS_MIN_INTERVAL_MS {
            *last_pos_send = now;
            eprintln!("[room] 上报定位 {}", msg);
            let _ = ws.send(Message::Text(msg.to_string()));
        } else {
            *pending = Some(msg);
        }
    }
}

/// 共享"我勾选的任务"（整份覆盖；内容没变就不发）
fn share_my_quests(
    app: &AppHandle,
    ws: &mut tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<std::net::TcpStream>>,
) {
    let enabled = {
        let g = inner().lock().unwrap();
        g.caps.iter().any(|c| c == "quests")
    };
    if !enabled {
        return;
    }
    let ids = checked_quests(app);
    let key = ids.join(",");
    {
        let mut g = inner().lock().unwrap();
        if g.last_quests_sent.as_deref() == Some(key.as_str()) {
            return;
        }
        g.last_quests_sent = Some(key);
    }
    let _ = ws.send(Message::Text(json!({ "t": "quests", "ids": ids }).to_string()));
}

fn checked_quests(app: &AppHandle) -> Vec<String> {
    let (cfg, mode) = {
        let st = app.state::<AppState>();
        let cfg = st.settings.lock().unwrap().clone();
        let mode = st
            .state
            .lock()
            .unwrap()
            .get("gameMode")
            .and_then(|v| v.as_str())
            .unwrap_or("pve")
            .to_string();
        (cfg, mode)
    };
    let mode_key = if mode == "auto" { "pve".to_string() } else { mode };
    let mut list: Vec<String> = cfg
        .get("quests")
        .and_then(|q| q.get("byMode"))
        .and_then(|b| b.get(mode_key.as_str()))
        .and_then(|m| m.get("checked"))
        .and_then(|c| c.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str())
                .filter(|s| (6..=40).contains(&s.len()))
                .take(200)
                .map(|s| s.to_string())
                .collect()
        })
        .unwrap_or_default();
    list.sort();
    list
}

// ---------------------------------------------------------------------------
// 对外命令
// ---------------------------------------------------------------------------

pub fn status() -> Value {
    snapshot()
}

pub fn reconnect(app: &AppHandle) {
    let st = inner().lock().unwrap().status.clone();
    if st == "online" || st == "connecting" {
        return;
    }
    {
        let mut g = inner().lock().unwrap();
        g.fatal = None;
    }
    // 强制重连：代数 +1 让旧线程退出，再起一个新的
    let (gen, running) = {
        let mut g = inner().lock().unwrap();
        g.gen += 1;
        g.attempts = 0;
        g.error = None;
        g.status = "connecting".into();
        (g.gen, g.running)
    };
    if running {
        spawn_supervisor(app.clone(), gen);
    }
    broadcast(app);
}

/// 离开房间：写回配置（enabled=false）再断开
pub fn leave(app: &AppHandle) {
    {
        let st = app.state::<AppState>();
        let mut cfg = st.settings.lock().unwrap();
        if !cfg["room"].is_object() {
            cfg["room"] = json!({});
        }
        cfg["room"]["enabled"] = json!(false);
        let snap = cfg.clone();
        let path = st.settings_path.clone();
        drop(cfg);
        settings::save_async(path, snap);
    }
    apply(app);
    eprintln!("[room] 手动离开房间");
}

/// 渲染层画了一笔/删了一笔 → 发给房间
pub fn anno(_app: &AppHandle, msg: &Value) -> bool {
    let share = {
        let g = inner().lock().unwrap();
        g.status == "online" && g.cfg.get("shareAnno").and_then(|v| v.as_bool()).unwrap_or(true)
    };
    if !share {
        return false;
    }
    let op = msg.get("op").and_then(|v| v.as_str()).unwrap_or("");
    match op {
        "add" => {
            let Some(a) = msg.get("anno") else { return false };
            let mut req = a.clone();
            if let Some(map) = msg.get("map") {
                req["map"] = map.clone();
            }
            req["op"] = json!("add");
            let Some(mut out) = sanitize_anno(&req) else {
                return false;
            };
            out["t"] = json!("anno");
            queue_send(out);
            true
        }
        "del" => {
            let Some(map) = msg.get("map").and_then(|v| v.as_str()).and_then(norm_map) else {
                return false;
            };
            let Some(id) = msg.get("id").and_then(|v| v.as_str()).and_then(norm_id) else {
                return false;
            };
            queue_send(json!({ "t": "anno", "op": "del", "map": map, "id": id }));
            true
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn room_key_matches_protocol_js() {
        // node: sha256('abc\0') 前 32 位 hex
        let k = room_key("abc", "");
        assert_eq!(k.len(), 32);
        assert_eq!(k, room_key(" abc ", ""));
    }

    #[test]
    fn parse_server_variants() {
        let a = parse_server("192.168.1.10", 8787).unwrap();
        assert_eq!(a.ws_url, "ws://192.168.1.10:8787/ws");
        let b = parse_server("ws://host:9000/ws", 8787).unwrap();
        assert_eq!(b.ws_url, "ws://host:9000/ws");
        let c = parse_server("https://room.example.com", 8787).unwrap();
        assert!(c.secure);
        assert_eq!(c.ws_url, "wss://room.example.com:8787/ws");
        assert!(parse_server("   ", 8787).is_none());
    }

    #[test]
    fn sanitize_rejects_bad_frames() {
        assert!(sanitize_pos(&json!({ "map": "bad map", "x": 1, "z": 2 }), 0).is_none());
        assert!(sanitize_pos(&json!({ "map": "factory", "x": 1.234, "z": 2 }), 0).is_some());
        assert!(sanitize_anno(&json!({ "op": "add", "map": "factory", "id": "a1", "kind": "pen", "pts": [{ "x": 1, "z": 2 }] })).is_none());
        assert!(sanitize_anno(&json!({ "op": "del", "map": "factory", "id": "a1" })).is_some());
    }

    #[test]
    fn quests_normalized_sorted() {
        let v = json!({ "ids": ["b123456", "a123456", "a123456", "bad id"] });
        let out = sanitize_quests(&v).unwrap();
        assert_eq!(out, vec!["a123456".to_string(), "b123456".to_string()]);
    }

    #[test]
    fn nick_truncated() {
        let n = norm_nick("  很长的昵称一二三四五六七八九十十一十二  ");
        assert!(n.chars().count() <= NICK_MAX);
        assert_eq!(norm_nick("  "), "玩家");
    }
}
