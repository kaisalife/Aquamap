//! 本机房间服务端（对齐 `Aquamap/server/server.js` 的默认配置）。
//!
//! 目标就是"轻"：没有数据库、没有账号、没有落盘（Electron 内嵌模式默认 `PERSIST=0`），
//! 一个进程 + 一张内存表。房间里人人平等：没有房主、没有管理、没有踢人，
//! 唯一的约束是"只能删自己的标注"。
//!
//! 传输：WebSocket 文本帧 JSON，服务端固定挂在 `/ws`；`/healthz` 给客户端"测试连接"用。
//! 房间号 = 客户端发来的 sha256 结果（日志只打前 6 位），所以反代/access log 也看不到明文。
//!
//! 与 Node 版的差异（都是"少一个功能也不会错"的省略）：
//!   - 不落盘（PERSIST 默认就是关的，重启即清）
//!   - 不做房间空置回收 TTL（空房间就是个空 Map，内存可忽略）
//!   - 不做服务端主动 ping（客户端每 25 s 会 ping，30 s 没消息就当死连接掐掉）

use crate::room::{
    norm_id, norm_map, norm_nick, norm_room_key, sanitize_anno, sanitize_pos, sanitize_quests,
    FRAME_MAX, PROTO,
};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, VecDeque};
use std::io::Write;
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::Duration;
use tungstenite::Message;

pub const SERVER_VERSION: &str = "2.0.0";
const DEFAULT_PORT: u16 = 8787;
const MAX_CONN_PER_IP: usize = 64;
const MAX_ROOM_PEERS: usize = 16;
const MAX_ANNOS_PER_ROOM: usize = 2000;
const STROKES_PER_MAP: usize = 400;
const POS_MIN_INTERVAL_MS: i64 = 200;
const IDLE_TIMEOUT_MS: i64 = 90_000;
const TICK_MS: u64 = 100;

enum Out {
    Text(String),
    Close,
}

struct Peer {
    id: String,
    nick: String,
    map: Option<String>,
    pos: Option<Value>,
    quests: Option<Vec<String>>,
    tx: mpsc::Sender<Out>,
    last_seen: i64,
    last_pos_at: i64,
    dropped: i64,
}

struct Room {
    peers: HashMap<String, Peer>,
    annos: HashMap<String, HashMap<String, Value>>,
    anno_count: usize,
}

struct Core {
    running: bool,
    port: u16,
    started_at: i64,
    rooms: HashMap<String, Room>,
    conn_per_ip: HashMap<String, usize>,
    log: VecDeque<String>,
    shutdown: Arc<AtomicBool>,
    last_error: String,
}

static CORE: OnceLock<Arc<Mutex<Core>>> = OnceLock::new();

fn core() -> &'static Arc<Mutex<Core>> {
    CORE.get_or_init(|| {
        Arc::new(Mutex::new(Core {
            running: false,
            port: DEFAULT_PORT,
            started_at: 0,
            rooms: HashMap::new(),
            conn_per_ip: HashMap::new(),
            log: VecDeque::new(),
            shutdown: Arc::new(AtomicBool::new(false)),
            last_error: String::new(),
        }))
    })
}

fn push_log(c: &mut Core, line: String) {
    c.log.push_back(line);
    while c.log.len() > 60 {
        c.log.pop_front();
    }
}

fn now_ms() -> i64 {
    crate::room::now_ms()
}

fn short(key: &str) -> String {
    key.chars().take(6).collect()
}

/// 本机内网 IPv4（设置页要告诉朋友"填这个地址"）
pub fn lan_addresses() -> Vec<String> {
    let mut out = Vec::new();
    if let Ok(sock) = std::net::UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("8.8.8.8:80").is_ok() {
            if let Ok(addr) = sock.local_addr() {
                let ip = addr.ip();
                if !ip.is_loopback() {
                    out.push(ip.to_string());
                }
            }
        }
    }
    out
}

/// 给设置页的状态快照
pub fn state() -> Value {
    let c = core().lock().unwrap();
    let peers: usize = c.rooms.values().map(|r| r.peers.len()).sum();
    let uptime = if c.running && c.started_at > 0 {
        ((now_ms() - c.started_at) / 1000).max(0)
    } else {
        0
    };
    json!({
        "running": c.running,
        "port": c.port,
        "lan": lan_addresses(),
        "maxConnPerIp": MAX_CONN_PER_IP,
        "error": c.last_error,
        "uptime": uptime,
        "rooms": c.rooms.len(),
        "peers": peers,
        "ver": SERVER_VERSION,
        "log": c.log.iter().cloned().collect::<Vec<String>>(),
    })
}

pub fn running() -> bool {
    core().lock().map(|c| c.running).unwrap_or(false)
}

/// 起服务端（幂等：已在跑直接返回当前状态）
pub fn start(want_port: u16) -> Value {
    let mut c = core().lock().unwrap();
    if c.running {
        drop(c);
        return json!({ "ok": true, "state": state() });
    }
    let bind_port = if want_port == 0 { DEFAULT_PORT } else { want_port };
    let listener = match TcpListener::bind(("0.0.0.0", bind_port)) {
        Ok(l) => l,
        Err(e) => {
            let msg = if e.kind() == std::io::ErrorKind::AddrInUse {
                format!("端口 {bind_port} 已被占用（是不是已经开着一个服务端？换个端口再试）")
            } else {
                format!("监听 {bind_port} 失败：{e}")
            };
            c.last_error = msg.clone();
            drop(c);
            return json!({ "ok": false, "error": msg, "state": state() });
        }
    };
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(bind_port);
    let _ = listener.set_nonblocking(true);
    let shutdown = Arc::new(AtomicBool::new(false));
    c.running = true;
    c.port = port;
    c.started_at = now_ms();
    c.last_error.clear();
    c.rooms.clear();
    c.conn_per_ip.clear();
    c.shutdown = shutdown.clone();
    c.log.clear();
    push_log(&mut c, format!("[local] 监听 0.0.0.0:{port}（协议 v{PROTO}）"));
    let core_arc = core().clone();
    drop(c);
    std::thread::spawn(move || accept_loop(listener, core_arc, shutdown));
    json!({ "ok": true, "state": state() })
}

/// 停服务端（幂等）；等后台线程把 running 置 false（最多 ~1.5 s）
pub fn stop() -> Value {
    let shutdown = core().lock().map(|c| c.shutdown.clone()).unwrap();
    shutdown.store(true, Ordering::SeqCst);
    for _ in 0..15 {
        if !running() {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    {
        let mut c = core().lock().unwrap();
        c.running = false;
    }
    push_log(&mut core().lock().unwrap(), "[local] 已停止".to_string());
    state()
}

fn accept_loop(listener: TcpListener, core_arc: Arc<Mutex<Core>>, shutdown: Arc<AtomicBool>) {
    loop {
        if shutdown.load(Ordering::SeqCst) {
            break;
        }
        match listener.accept() {
            Ok((stream, addr)) => {
                let ip = addr.ip().to_string();
                let _ = stream.set_nodelay(true);
                let core2 = core_arc.clone();
                let sd = shutdown.clone();
                std::thread::spawn(move || handle_incoming(stream, ip, core2, sd));
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(_) => std::thread::sleep(Duration::from_millis(50)),
        }
    }
    let mut c = core_arc.lock().unwrap();
    c.running = false;
    push_log(&mut c, "[local] 监听已关闭".to_string());
}

/// 先"偷看"请求头：是 WebSocket 升级就去握手，否则当普通 HTTP（健康检查/状态页）
fn handle_incoming(stream: TcpStream, ip: String, core_arc: Arc<Mutex<Core>>, shutdown: Arc<AtomicBool>) {
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1500)));
    let mut peek = [0u8; 2048];
    let n = match stream.peek(&mut peek) {
        Ok(n) => n,
        Err(_) => return,
    };
    let head = String::from_utf8_lossy(&peek[..n]).to_lowercase();
    if !head.contains("upgrade: websocket") {
        let first = head.lines().next().unwrap_or("");
        let path = first.split_whitespace().nth(1).unwrap_or("/");
        let (status, ctype, body) = if path.starts_with("/healthz") {
            ("200 OK", "application/json; charset=utf-8", health_body())
        } else if path == "/" || path.starts_with("/status") {
            ("200 OK", "text/plain; charset=utf-8", status_text())
        } else {
            ("404 Not Found", "application/json; charset=utf-8", json!({ "ok": false, "error": "not found" }).to_string())
        };
        let resp = format!(
            "HTTP/1.1 {status}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
            body.as_bytes().len()
        );
        let mut s = stream;
        let _ = s.set_write_timeout(Some(Duration::from_millis(1000)));
        let _ = s.write_all(resp.as_bytes());
        return;
    }
    // 单 IP 并发上限
    {
        let mut c = core_arc.lock().unwrap();
        let used = *c.conn_per_ip.get(&ip).unwrap_or(&0);
        if used >= MAX_CONN_PER_IP {
            drop(c);
            let mut s = stream;
            let _ = s.write_all(b"HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
            return;
        }
        c.conn_per_ip.insert(ip.clone(), used + 1);
    }
    std::thread::spawn(move || {
        let _ = stream.set_nonblocking(false);
        let _ = stream.set_read_timeout(Some(Duration::from_millis(TICK_MS)));
        let ws = match tungstenite::accept(stream) {
            Ok(ws) => ws,
            Err(_) => {
                dec_ip(&core_arc, &ip);
                return;
            }
        };
        conn_loop(ws, ip.clone(), core_arc.clone(), shutdown);
        dec_ip(&core_arc, &ip);
    });
}

fn dec_ip(core_arc: &Arc<Mutex<Core>>, ip: &str) {
    let mut c = core_arc.lock().unwrap();
    let n = c.conn_per_ip.get(ip).copied().unwrap_or(1).saturating_sub(1);
    if n == 0 {
        c.conn_per_ip.remove(ip);
    } else {
        c.conn_per_ip.insert(ip.to_string(), n);
    }
}

fn health_body() -> String {
    let c = core().lock().unwrap();
    let peers: usize = c.rooms.values().map(|r| r.peers.len()).sum();
    json!({
        "ok": true,
        "name": "aquamap-server",
        "ver": SERVER_VERSION,
        "proto": PROTO,
        "uptime": if c.started_at > 0 { ((now_ms() - c.started_at) / 1000).max(0) } else { 0 },
        "rooms": c.rooms.len(),
        "peers": peers,
        "maxRoomPeers": MAX_ROOM_PEERS,
        "persist": false,
    })
    .to_string()
}

fn status_text() -> String {
    let c = core().lock().unwrap();
    let peers: usize = c.rooms.values().map(|r| r.peers.len()).sum();
    let up = if c.started_at > 0 { ((now_ms() - c.started_at) / 1000).max(0) } else { 0 };
    format!(
        "aquamap-server v{SERVER_VERSION}（协议 v{PROTO}）\n运行 {up}s · 房间 {} 个 · 在线 {peers} 人\n健康检查：GET /healthz    WebSocket：/ws",
        c.rooms.len()
    )
}

// ---------------------------------------------------------------------------
// 一条连接
// ---------------------------------------------------------------------------

fn conn_loop(
    mut ws: tungstenite::WebSocket<TcpStream>,
    _ip: String,
    core_arc: Arc<Mutex<Core>>,
    shutdown: Arc<AtomicBool>,
) {
    let (tx, rx) = mpsc::channel::<Out>();
    let mut joined: Option<(String, String)> = None; // (roomKey, peerId)

    loop {
        if shutdown.load(Ordering::SeqCst) {
            let _ = ws.send(Message::Close(None));
            break;
        }
        // 1) 把别的线程广播过来的消息写出去
        let mut closing = false;
        while let Ok(out) = rx.try_recv() {
            match out {
                Out::Text(t) => {
                    if ws.send(Message::Text(t)).is_err() {
                        closing = true;
                        break;
                    }
                }
                Out::Close => {
                    closing = true;
                    break;
                }
            }
        }
        if closing {
            let _ = ws.close(None);
            break;
        }
        // 2) 读一条（100 ms 超时回到循环）
        match ws.read() {
            Ok(Message::Text(text)) => {
                if text.len() > FRAME_MAX {
                    let _ = ws.send(Message::Text(err_frame("too-large", "帧非法或过大").to_string()));
                    break;
                }
                let parsed: Option<Value> = serde_json::from_str(&text).ok();
                let Some(m) = parsed.filter(|v| v.is_object()) else {
                    let _ = ws.send(Message::Text(err_frame("bad-json", "帧非法或过大").to_string()));
                    continue;
                };
                if joined.is_none() {
                    if m.get("t").and_then(|v| v.as_str()) != Some("hello") {
                        let _ = ws.send(Message::Text(err_frame("need-hello", "第一帧必须是 hello").to_string()));
                        break;
                    }
                    match on_hello(&core_arc, &tx, &m) {
                        Ok(id) => joined = Some(id),
                        Err(_) => {
                            let _ = ws.close(None);
                            break;
                        }
                    }
                    continue;
                }
                let (room_key, peer_id) = joined.clone().unwrap();
                on_frame(&core_arc, &room_key, &peer_id, &m);
            }
            Ok(Message::Binary(_)) => {}
            Ok(Message::Ping(p)) => {
                let _ = ws.send(Message::Pong(p));
            }
            Ok(Message::Pong(_)) => {}
            Ok(Message::Close(_)) => break,
            Ok(Message::Frame(_)) => {}
            Err(e) => {
                if crate::room::ws_timeout_err(&e) {
                    // 连接空闲超过 90 s：客户端 25 s 一次 ping，这么久没消息说明已经死了
                    if let Some((room_key, peer_id)) = joined.as_ref() {
                        let last = core_arc
                            .lock()
                            .ok()
                            .and_then(|c| c.rooms.get(room_key).and_then(|r| r.peers.get(peer_id)).map(|p| p.last_seen))
                            .unwrap_or_else(now_ms);
                        if now_ms() - last > IDLE_TIMEOUT_MS {
                            break;
                        }
                    }
                    continue;
                }
                break;
            }
        }
    }
    if let Some((room_key, peer_id)) = joined {
        leave_room(&core_arc, &room_key, &peer_id);
    }
}

fn err_frame(code: &str, msg: &str) -> Value {
    json!({ "t": "err", "code": code, "msg": msg })
}

fn send(tx: &mpsc::Sender<Out>, v: Value) {
    let _ = tx.send(Out::Text(v.to_string()));
}

fn on_hello(core_arc: &Arc<Mutex<Core>>, tx: &mpsc::Sender<Out>, m: &Value) -> Result<(String, String), ()> {
    if m.get("v").and_then(|v| v.as_i64()) != Some(PROTO) {
        send(tx, err_frame("bad-version", &format!("服务端协议 v{PROTO}，客户端 v{}，请升级其中一端", m.get("v").and_then(|v| v.as_i64()).unwrap_or(0))));
        return Err(());
    }
    let key = m.get("room").and_then(|v| v.as_str()).and_then(norm_room_key);
    let Some(key) = key else {
        send(tx, err_frame("bad-room", "房间号非法"));
        return Err(());
    };
    let nick = norm_nick(m.get("nick").and_then(|v| v.as_str()).unwrap_or(""));
    let pid = m
        .get("pid")
        .and_then(|v| v.as_str())
        .filter(|s| (4..=40).contains(&s.len()) && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'))
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("{:012x}", now_ms() as u64 ^ (std::process::id() as u64) << 20));

    let mut c = core_arc.lock().unwrap();
    let room = c.rooms.entry(key.clone()).or_insert_with(|| Room {
        peers: HashMap::new(),
        annos: HashMap::new(),
        anno_count: 0,
    });
    // 同一身份重连：把旧连接顶掉
    if room.peers.contains_key(&pid) {
        if let Some(old) = room.peers.remove(&pid) {
            let _ = old.tx.send(Out::Text(json!({ "t": "err", "code": "replaced", "msg": "相同身份在别处重连" }).to_string()));
            let _ = old.tx.send(Out::Close);
        }
    }
    if room.peers.len() >= MAX_ROOM_PEERS {
        send(tx, err_frame("room-full", &format!("房间人数已满（上限 {MAX_ROOM_PEERS} 人）")));
        return Err(());
    }
    let peers_public: Vec<Value> = room
        .peers
        .values()
        .map(|p| {
            let mut v = json!({ "id": p.id, "nick": p.nick, "map": p.map });
            if let Some(pos) = &p.pos {
                v["pos"] = pos.clone();
            }
            if let Some(q) = &p.quests {
                if !q.is_empty() {
                    v["quests"] = json!(q);
                }
            }
            v
        })
        .collect();
    let annos = annos_for(room);
    let quests = quests_for(room);
    room.peers.insert(
        pid.clone(),
        Peer {
            id: pid.clone(),
            nick: nick.clone(),
            map: None,
            pos: None,
            quests: None,
            tx: tx.clone(),
            last_seen: now_ms(),
            last_pos_at: 0,
            dropped: 0,
        },
    );
    push_log(&mut c, format!("join {} nick={nick} id={pid}", short(&key)));
    drop(c);

    send(tx, json!({
        "t": "welcome",
        "proto": PROTO,
        "ver": SERVER_VERSION,
        "caps": crate::room::CAPS,
        "self": { "id": pid, "nick": nick },
        "peers": peers_public,
        "annos": annos,
        "quests": quests,
    }));
    broadcast(core_arc, &key, json!({
        "t": "peer-join",
        "peer": { "id": pid, "nick": nick, "map": Value::Null, "pos": Value::Null, "quests": Value::Null },
    }), Some(&pid));
    Ok((key, pid))
}

fn annos_for(room: &Room) -> Map<String, Value> {
    let mut out = Map::new();
    for (map_id, by_id) in &room.annos {
        if by_id.is_empty() {
            continue;
        }
        out.insert(map_id.clone(), Value::Array(by_id.values().cloned().collect()));
    }
    out
}

fn quests_for(room: &Room) -> Map<String, Value> {
    let mut out = Map::new();
    for p in room.peers.values() {
        if let Some(q) = &p.quests {
            if !q.is_empty() {
                out.insert(p.id.clone(), json!(q));
            }
        }
    }
    out
}

fn broadcast(core_arc: &Arc<Mutex<Core>>, room_key: &str, msg: Value, except: Option<&str>) {
    let raw = msg.to_string();
    let txs: Vec<mpsc::Sender<Out>> = {
        let c = core_arc.lock().unwrap();
        match c.rooms.get(room_key) {
            Some(room) => room
                .peers
                .values()
                .filter(|p| except.map(|e| e != p.id).unwrap_or(true))
                .map(|p| p.tx.clone())
                .collect(),
            None => Vec::new(),
        }
    };
    for tx in txs {
        let _ = tx.send(Out::Text(raw.clone()));
    }
}

fn on_frame(core_arc: &Arc<Mutex<Core>>, room_key: &str, peer_id: &str, m: &Value) {
    let t = m.get("t").and_then(|v| v.as_str()).unwrap_or("");
    match t {
        "ping" => {
            let tx = {
                let c = core_arc.lock().unwrap();
                c.rooms.get(room_key).and_then(|r| r.peers.get(peer_id)).map(|p| p.tx.clone())
            };
            if let Some(tx) = tx {
                send(&tx, json!({ "t": "pong", "now": now_ms() }));
            }
        }
        "map" => {
            let Some(map) = m.get("map").and_then(|v| v.as_str()).and_then(norm_map) else { return };
            let changed = {
                let mut c = core_arc.lock().unwrap();
                let Some(p) = c.rooms.get_mut(room_key).and_then(|r| r.peers.get_mut(peer_id)) else { return };
                if p.map.as_deref() == Some(map.as_str()) {
                    false
                } else {
                    p.map = Some(map.clone());
                    p.pos = None;
                    p.last_seen = now_ms();
                    true
                }
            };
            if changed {
                broadcast(core_arc, room_key, json!({ "t": "peer-map", "id": peer_id, "map": map, "pos": Value::Null }), Some(peer_id));
            }
        }
        "newraid" => {
            let had = {
                let mut c = core_arc.lock().unwrap();
                let Some(p) = c.rooms.get_mut(room_key).and_then(|r| r.peers.get_mut(peer_id)) else { return };
                let had = p.pos.is_some();
                p.pos = None;
                had
            };
            if had {
                broadcast(core_arc, room_key, json!({ "t": "peer-reset", "id": peer_id }), Some(peer_id));
            }
        }
        "pos" => {
            let now = now_ms();
            let (allow, payload): (bool, Option<Value>) = {
                let mut c = core_arc.lock().unwrap();
                let Some(p) = c.rooms.get_mut(room_key).and_then(|r| r.peers.get_mut(peer_id)) else { return };
                if now - p.last_pos_at < POS_MIN_INTERVAL_MS {
                    p.dropped += 1;
                    let too_much = p.dropped > 200;
                    (false, if too_much { Some(err_frame("rate-limit", "位置上报过于频繁")) } else { None })
                } else {
                    match sanitize_pos(m, now) {
                        Some(pos) => {
                            p.dropped = 0;
                            p.last_pos_at = now;
                            p.last_seen = now;
                            p.map = pos.get("map").and_then(|v| v.as_str()).map(|s| s.to_string());
                            p.pos = Some(pos.clone());
                            (true, Some(pos))
                        }
                        None => (false, None),
                    }
                }
            };
            if let Some(v) = payload {
                if allow {
                    let mut msg = json!({ "t": "peer-pos", "id": peer_id });
                    if let (Some(dst), Some(src)) = (msg.as_object_mut(), v.as_object()) {
                        for (k, val) in src {
                            dst.insert(k.clone(), val.clone());
                        }
                    }
                    broadcast(core_arc, room_key, msg, Some(peer_id));
                } else {
                    let tx = {
                        let c = core_arc.lock().unwrap();
                        c.rooms.get(room_key).and_then(|r| r.peers.get(peer_id)).map(|p| p.tx.clone())
                    };
                    if let Some(tx) = tx {
                        send(&tx, v);
                    }
                }
            }
        }
        "anno" => {
            let Some(a) = sanitize_anno(m) else { return };
            let op = a.get("op").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let map = a.get("map").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let id = a.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let mut out: Option<Value> = None;
            let mut err: Option<Value> = None;
            {
                let mut c = core_arc.lock().unwrap();
                let Some(room) = c.rooms.get_mut(room_key) else { return };
                if op == "add" {
                    let existed = room.annos.get(&map).map(|m| m.contains_key(&id)).unwrap_or(false);
                    if !existed && room.anno_count >= MAX_ANNOS_PER_ROOM {
                        err = Some(err_frame("anno-limit", "房间标注数量已达上限"));
                    } else if !existed && room.annos.get(&map).map(|m| m.len()).unwrap_or(0) >= STROKES_PER_MAP {
                        err = Some(err_frame("anno-limit", "这张图的标注数量已达上限"));
                    } else {
                        let by_map = room.annos.entry(map.clone()).or_default();
                        if let Some(prev) = by_map.get(&id) {
                            if prev.get("owner").and_then(|v| v.as_str()) != Some(peer_id) {
                                return; // 别人的 id 不能被你覆盖
                            }
                        }
                        let mut item = a.clone();
                        item["owner"] = json!(peer_id);
                        item["at"] = json!(now_ms());
                        by_map.insert(id.clone(), item.clone());
                        if !existed {
                            room.anno_count += 1;
                        }
                        out = Some(item);
                    }
                } else {
                    let by_map = room.annos.get_mut(&map);
                    let Some(by_map) = by_map else { return };
                    let Some(prev) = by_map.get(&id) else { return };
                    if prev.get("owner").and_then(|v| v.as_str()) != Some(peer_id) {
                        return;
                    }
                    by_map.remove(&id);
                    room.anno_count = room.anno_count.saturating_sub(1);
                    if by_map.is_empty() {
                        room.annos.remove(&map);
                    }
                    out = Some(json!({ "op": "del", "map": map, "id": id, "owner": peer_id }));
                }
            }
            if let Some(e) = err {
                let tx = {
                    let c = core_arc.lock().unwrap();
                    c.rooms.get(room_key).and_then(|r| r.peers.get(peer_id)).map(|p| p.tx.clone())
                };
                if let Some(tx) = tx {
                    send(&tx, e);
                }
                return;
            }
            if let Some(item) = out {
                let mut msg = json!({ "t": "anno" });
                if let (Some(dst), Some(src)) = (msg.as_object_mut(), item.as_object()) {
                    for (k, v) in src {
                        dst.insert(k.clone(), v.clone());
                    }
                }
                broadcast(core_arc, room_key, msg, None);
            }
        }
        "quests" => {
            let ids = sanitize_quests(m);
            let Some(ids) = ids else { return };
            {
                let mut c = core_arc.lock().unwrap();
                let Some(p) = c.rooms.get_mut(room_key).and_then(|r| r.peers.get_mut(peer_id)) else { return };
                p.quests = if ids.is_empty() { None } else { Some(ids.clone()) };
                p.last_seen = now_ms();
            }
            broadcast(core_arc, room_key, json!({ "t": "peer-quests", "id": peer_id, "ids": ids }), Some(peer_id));
        }
        _ => {}
    }
    // 任何一帧都算"活着"
    if let Ok(mut c) = core_arc.lock() {
        if let Some(p) = c.rooms.get_mut(room_key).and_then(|r| r.peers.get_mut(peer_id)) {
            p.last_seen = now_ms();
        }
    }
}

fn leave_room(core_arc: &Arc<Mutex<Core>>, room_key: &str, peer_id: &str) {
    let removed = {
        let mut c = core_arc.lock().unwrap();
        match c.rooms.get_mut(room_key) {
            Some(room) => room.peers.remove(peer_id).is_some(),
            None => false,
        }
    };
    if removed {
        broadcast(core_arc, room_key, json!({ "t": "peer-left", "id": peer_id }), None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn health_has_proto() {
        let v: Value = serde_json::from_str(&health_body()).unwrap();
        assert_eq!(v["proto"], json!(PROTO));
        assert_eq!(v["ok"], json!(true));
    }
}
